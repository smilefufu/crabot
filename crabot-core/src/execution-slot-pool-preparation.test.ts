import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { ExecutionSlotPoolPreparationJournal, prepareInstalledExecutionSlotPools, readPreparedExecutionSlotPools } from './execution-slot-pool-preparation.js'
import { installedExecutionSlotPoolPlan } from './execution-installed-slot-pool-plan.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'

const mib=1048576,uuid=(n:number)=>'51000000-0000-4000-8000-'+String(n).padStart(12,'0')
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
function fixture(capacity?: LinuxExecutionInstalledProfile['capacity']){
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-pool-preparation-')));directories.push(directory);fs.chmodSync(directory,0o700)
  const p=profile(),file=path.join(directory,'pool-preparation.json');let owned=true
  if (capacity) {
    p.platform.memory_bytes += capacity.memory_bytes - p.capacity.memory_bytes
    p.platform.pids += capacity.pids - p.capacity.pids
    p.capacity = capacity
  }
  const owner=()=>{if(!owned)throw new Error('owner lost')}
  ExecutionPlatformState.initialize(directory,p.state_limits,[],owner)
  const open=()=>{const db=new ExecutionPlatformState(directory,p.state_limits,owner);stores.push(db);return db}
  let db=open()
  const journal=()=>new ExecutionSlotPoolPreparationJournal(file,p,binding,owner)
  const effects=new Map<string,LinuxExecutionResourceIdentity>()
  const driver={assertFresh:vi.fn(async()=>{}),create:vi.fn(async(slot:ReturnType<typeof installedExecutionSlotPoolPlan>[number],_operation_id:string)=>{
    const identity={boot_id:binding.boot_id,cgroup_inode:String(100+effects.size),invocation_id:String(effects.size+1).padStart(32,'0')}
    effects.set(slot.baseline.baseline_id,identity);return identity
  }),observe:vi.fn(async(slot:ReturnType<typeof installedExecutionSlotPoolPlan>[number],_operation_id:string)=>effects.get(slot.baseline.baseline_id)??null)}
  return {p,file,journal,driver,effects,owner,lose:()=>{owned=false},db:()=>db,
    reopen:()=>{db.close();db=open()},run:(j=journal())=>prepareInstalledExecutionSlotPools(j,p,binding,db,driver,owner)}
}

describe.skipIf(!process.getuid)('first fixed pool preparation, actual bounded SQL with Native driver seam',()=>{
  it('persists original intent before each unique effect and publishes only complete paired inventory',async()=>{
    const f=fixture(),create=f.driver.create.getMockImplementation()!
    f.driver.create.mockImplementation(async(slot,operation)=>{
      const record=f.journal().read()!,index=record.slots.findIndex(row=>row.slot.baseline.baseline_id===slot.baseline.baseline_id)
      expect(record.phase).toBe('preparing');expect(record.operation_id).toBe(operation)
      expect(record.slots[index]).toMatchObject({phase:'dispatching',identity:null})
      expect(f.db().list('pool_slot')).toHaveLength(index)
      expect(()=>readPreparedExecutionSlotPools(f.journal(),f.db())).toThrow()
      return create(slot,operation)
    })
    const slots=await f.run()
    expect(slots.filter(s=>s.baseline.kind==='control')).toHaveLength(3);expect(slots.filter(s=>s.baseline.kind==='work')).toHaveLength(4)
    expect(f.driver.create).toHaveBeenCalledTimes(7);expect(f.db().list('pool_baseline')).toHaveLength(7)
    expect(f.db().list('instance')).toEqual([]);expect(f.db().list('commitment')).toEqual([])
    expect(f.journal().read()!.phase).toBe('prepared');expect(fs.statSync(f.file).mode&0o777).toBe(0o600)
    expect(fs.readdirSync(path.dirname(f.file)).sort()).toEqual(['execution-state.sqlite','pool-preparation.json'])
  })

  it('reopens an issued creation with a lost result, observes its original operation, and never recreates it',async()=>{
    const f=fixture(),create=f.driver.create.getMockImplementation()!
    f.driver.create.mockImplementationOnce(async(slot,operation)=>{await create(slot,operation);throw new Error('creation acknowledgment lost')})
    await expect(f.run()).rejects.toThrow('acknowledgment lost')
    const original=f.journal().read()!;f.reopen()
    const slots=await f.run()
    expect(f.driver.observe.mock.calls[0]).toEqual([original.slots[0].slot,original.operation_id])
    expect(f.driver.create).toHaveBeenCalledTimes(7);expect(slots).toHaveLength(7)
    expect(f.journal().read()!.operation_id).toBe(original.operation_id)
  })

  it('does not reinterpret an absent issued effect as not dispatched',async()=>{
    const f=fixture();f.driver.create.mockRejectedValueOnce(new Error('dispatch outcome unknown'))
    await expect(f.run()).rejects.toThrow('outcome unknown');const original=fs.readFileSync(f.file)
    f.reopen();await expect(f.run()).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'})
    expect(f.driver.create).toHaveBeenCalledTimes(1);expect(f.driver.assertFresh).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(f.file)).toEqual(original);expect(f.db().list('pool_slot')).toEqual([])
  })

  it('recovers the original pair after SQL committed but its caller missed confirmation',async()=>{
    const f=fixture(),commit=f.db().commit.bind(f.db())
    vi.spyOn(f.db(),'commit').mockImplementationOnce(changes=>{commit(changes);throw new Error('SQL acknowledgment lost')})
    await expect(f.run()).rejects.toThrow('SQL acknowledgment lost');const original=f.journal().read()!
    expect(original.slots[0].phase).toBe('observed');expect(f.db().list('pool_slot')).toHaveLength(1)
    f.reopen();await f.run()
    expect(f.driver.create).toHaveBeenCalledTimes(7);expect(f.db().list('pool_slot')).toHaveLength(7)
    expect(f.journal().read()!.operation_id).toBe(original.operation_id)
  })

  it('publishes an observed original effect after the SQL transaction never committed',async()=>{
    const f=fixture();vi.spyOn(f.db(),'commit').mockImplementationOnce(()=>{throw new Error('before SQL commit')})
    await expect(f.run()).rejects.toThrow('before SQL commit');expect(f.db().list('pool_slot')).toEqual([])
    f.reopen();await f.run();expect(f.driver.create).toHaveBeenCalledTimes(7);expect(f.driver.observe).toHaveBeenCalledTimes(1)
  })

  it('does not commit a completion after original owner loss during native creation',async()=>{
    const f=fixture(),create=f.driver.create.getMockImplementation()!
    f.driver.create.mockImplementationOnce(async(slot,operation)=>{const result=await create(slot,operation);f.lose();return result})
    await expect(f.run()).rejects.toThrow('owner lost')
    expect(JSON.parse(fs.readFileSync(f.file,'utf8')).slots[0].phase).toBe('dispatching')
  })

  it('keeps a partial pool unavailable if the original native identity changes before completion',async()=>{
    const f=fixture(),commit=f.db().commit.bind(f.db())
    vi.spyOn(f.db(),'commit').mockImplementationOnce(changes=>{commit(changes);throw new Error('interrupt')})
    await expect(f.run()).rejects.toThrow('interrupt')
    const id=[...f.effects.keys()][0];f.effects.set(id,{...f.effects.get(id)!,cgroup_inode:'999'})
    f.reopen();await expect(f.run()).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'})
    expect(f.driver.create).toHaveBeenCalledTimes(1);expect(f.journal().read()!.phase).toBe('preparing')
  })

  it.each(['instance','baseline','orphan','mismatched_pair'] as const)('refuses %s inventory without another native effect',async kind=>{
    const f=fixture(),commit=f.db().commit.bind(f.db())
    if(kind==='instance')f.db().commit([{kind:'instance',key:'old',before:null,after:{instance_id:'old',limit:{memory_bytes:10,pids:1}}}])
    else {
      vi.spyOn(f.db(),'commit').mockImplementationOnce(changes=>{commit(changes);throw new Error('interrupt')})
      await expect(f.run()).rejects.toThrow('interrupt');vi.restoreAllMocks();f.reopen()
      const row=f.db().list('pool_slot')[0],id=row.baseline.baseline_id
      if(kind==='orphan')f.db().commit([{kind:'pool_baseline',key:id,before:row.baseline,after:null}])
      else if(kind==='baseline')f.db().commit([{kind:'baseline',key:id,before:null,after:{baseline_id:id,instance_id:'old',resources:{memory_bytes:10,pids:1}}}])
      else f.db().commit([{kind:'pool_slot',key:id,before:row,after:{...row,identity:{...row.identity,cgroup_inode:'999'}}}])
    }
    const count=f.driver.create.mock.calls.length
    await expect(f.run()).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'});expect(f.driver.create).toHaveBeenCalledTimes(count)
    if(kind==='instance')expect(fs.existsSync(f.file)).toBe(false)
  })

  it('keeps prepared initial provenance usable after legitimate runtime activity without claiming fresh Native proof',async()=>{
    const f=fixture(),slots=await f.run(),before=fs.readFileSync(f.file)
    f.db().commit([{kind:'instance',key:'registered',before:null,after:{instance_id:'registered',limit:{memory_bytes:10,pids:1}}}])
    f.driver.observe.mockRejectedValue(new Error('no current proof'))
    await expect(f.run()).resolves.toEqual(slots);expect(f.driver.create).toHaveBeenCalledTimes(7)
    expect(f.driver.observe).not.toHaveBeenCalled();expect(fs.readFileSync(f.file)).toEqual(before)
  })

  it.each(['boot_id','core_id','profile_sha256'] as const)('refuses a changed %s without rewriting original provenance',async field=>{
    const f=fixture();await f.run();const before=fs.readFileSync(f.file)
    const next={...binding,[field]:field==='boot_id'?uuid(2):'c'.repeat(64)}
    expect(()=>new ExecutionSlotPoolPreparationJournal(f.file,f.p,next,f.owner)).toThrow()
    expect(fs.readFileSync(f.file)).toEqual(before);expect(f.driver.create).toHaveBeenCalledTimes(7)
  })

  it('rejects skipping a durable dispatch phase or inventing an initially prepared receipt',async()=>{
    const f=fixture();f.driver.assertFresh.mockRejectedValueOnce(new Error('read-only conflict'))
    await expect(f.run()).rejects.toThrow('read-only conflict');expect(f.driver.create).not.toHaveBeenCalled()
    const record=f.journal().read()!,row=record.slots[0]
    row.phase='observed';row.identity={boot_id:binding.boot_id,cgroup_inode:'1',invocation_id:'1'.repeat(32)}
    expect(()=>f.journal().write(record)).toThrow()
    const other=path.join(path.dirname(f.file),'other.json'),journal=new ExecutionSlotPoolPreparationJournal(other,f.p,binding,f.owner)
    record.phase='prepared';for(const r of record.slots){r.phase='observed';r.identity=row.identity}
    expect(()=>journal.write(record)).toThrow();expect(fs.existsSync(other)).toBe(false)
  })

  it.each([
    { tier: '5 GiB', memory_bytes: 5120 * mib, pids: 1024, controls: 3 },
    { tier: '7 GiB', memory_bytes: 7168 * mib, pids: 1280, controls: 4 },
    { tier: '200 online and one full work', memory_bytes: 222_969_200_640, pids: 51_826, controls: 200 },
    { tier: 'one byte short', memory_bytes: 222_969_200_639, pids: 51_826, controls: null },
    { tier: 'one task short', memory_bytes: 222_969_200_640, pids: 51_825, controls: null },
  ])('checks the $tier release at the first system pool preparation', async ({ memory_bytes, pids, controls }) => {
    const f = fixture({ memory_bytes, pids })
    const nativeBoundary = new Error('stop before the first native slot')
    f.driver.assertFresh.mockRejectedValueOnce(nativeBoundary)
    if (controls === null) {
      await expect(f.run()).rejects.toMatchObject({ code: 'CRABOT_EXECUTION_PROFILE_UNVERIFIED' })
      expect(fs.existsSync(f.file)).toBe(false)
      expect(f.driver.assertFresh).not.toHaveBeenCalled()
    } else {
      await expect(f.run()).rejects.toBe(nativeBoundary)
      const slots = f.journal().read()!.slots
      expect(slots.filter(row => row.slot.baseline.kind === 'control')).toHaveLength(controls)
      expect(slots.filter(row => row.slot.baseline.kind === 'work')).toHaveLength(controls + 1)
    }
    expect(f.db().list('pool_baseline')).toEqual([])
    expect(f.db().list('pool_lease')).toEqual([])
    expect(f.driver.create).not.toHaveBeenCalled()
  })

  it('keeps the original uncertain outcome if the pool receipt is missing but its database is occupied', async () => {
    const f = fixture({ memory_bytes: 222_969_200_639, pids: 51_826 })
    const previous = { instance_id: 'old', limit: { memory_bytes: 10, pids: 1 } }
    f.db().commit([{ kind: 'instance', key: 'old', before: null, after: previous }])
    await expect(f.run()).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.db().read('instance', 'old')).toEqual(previous)
    expect(fs.existsSync(f.file)).toBe(false)
    expect(f.driver.assertFresh).not.toHaveBeenCalled()
  })

  it('resumes an original 200-control preparation without requalifying it as a new release', async () => {
    const f = fixture({ memory_bytes: 222_969_200_639, pids: 51_826 }), journal = f.journal()
    const operation_id = uuid(3), slots = installedExecutionSlotPoolPlan(f.p, operation_id)
    journal.write({ version: 1, operation_id, binding, phase: 'preparing',
      slots: slots.map(slot => ({ slot, phase: 'reserved', identity: null })) })
    const original = fs.readFileSync(f.file), nativeBoundary = new Error('resume original native step')
    f.driver.assertFresh.mockRejectedValueOnce(nativeBoundary)
    await expect(f.run(journal)).rejects.toBe(nativeBoundary)
    expect(fs.readFileSync(f.file)).toEqual(original)
    expect(f.driver.assertFresh).toHaveBeenCalledWith(slots[0])
    expect(f.driver.create).not.toHaveBeenCalled()
  })

  it('derives deterministic independent role pools and bounds the 200/201-position journal',()=>{
    const p=profile(),operation=uuid(3),a=installedExecutionSlotPoolPlan(p,operation),b=installedExecutionSlotPoolPlan(p,operation)
    expect(a).toEqual(b);expect(new Set(a.map(s=>s.baseline.pool_id)).size).toBe(2)
    expect(new Set(a.map(s=>s.baseline.baseline_id)).size).toBe(7)
    expect(a.some(s=>'uid' in s || 'instance_id' in s.baseline)).toBe(false)
    p.capacity={memory_bytes:400*1024*mib,pids:100000};p.platform={...p.platform,memory_bytes:402*1024*mib,pids:101000}
    const large=installedExecutionSlotPoolPlan(p,operation)
    expect(large).toHaveLength(401)
    expect(Buffer.byteLength(JSON.stringify({version:1,operation_id:operation,binding,phase:'preparing',slots:large.map(slot=>({slot,phase:'reserved',identity:null}))}))).toBeLessThan(524288)
    expect(()=>installedExecutionSlotPoolPlan({...p,free_program:'arbitrary'},operation)).toThrow()
  })
})
