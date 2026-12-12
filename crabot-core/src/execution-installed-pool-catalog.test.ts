import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { ExecutionSlotPoolPreparationJournal, prepareInstalledExecutionSlotPools } from './execution-slot-pool-preparation.js'
import { recoverInstalledExecutionPoolCatalog } from './execution-installed-pool-catalog.js'
import { installedExecutionPoolAccountPlan } from './execution-installed-pool-accounts.js'
import { executionAccountBinding } from './execution-account-binding.js'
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

async function fixture(){
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-installed-pool-')));directories.push(directory);fs.chmodSync(directory,0o700)
  const p=profile(),owner=vi.fn(),file=path.join(directory,'pool-preparation.json')
  ExecutionPlatformState.initialize(directory,p.state_limits,[],owner)
  const db=new ExecutionPlatformState(directory,p.state_limits,owner);stores.push(db)
  const journal=new ExecutionSlotPoolPreparationJournal(file,p,binding,owner)
  const slots=await prepareInstalledExecutionSlotPools(journal,p,binding,db,{assertFresh:async()=>{},
    create:async slot=>({boot_id:binding.boot_id,cgroup_inode:String(slot.baseline.slot_id),invocation_id:'a'.repeat(32)}),observe:async()=>null},owner)
  const accounts=[1,2].map(i=>({uid:62000+i,gid:62000+i,user:'qa'+i,home:'/home/qa'+i,data_dir:'/home/qa'+i+'/.crabot/data-'+i*100,
    port_offset:i*100,enabled:true,autostart:false}))
  for(const account of accounts){
    const plan=installedExecutionPoolAccountPlan(account,p)
    db.commit([{kind:'instance',key:plan.instance_id,before:null,after:{instance_id:plan.instance_id,limit:plan.limit}},
      {kind:'provision',key:plan.instance_id,before:null,after:{version:1,operation_id:uuid(account.uid),uid:account.uid,instance_id:plan.instance_id,
        binding_sha256:executionAccountBinding(account),profile_sha256:plan.profile_sha256,phase:'prepared'}}])
  }
  const objects={max_control_slots:3,max_work_slots:4} as LinuxExecutionObjectCapacityProfile
  const read=()=>recoverInstalledExecutionPoolCatalog(journal,db,accounts,p,objects,binding.boot_id)
  return {db,journal,file,p,slots,accounts,objects,read}
}

describe.skipIf(!process.getuid)('installed pool catalog from actual original preparation and SQLite',()=>{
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
