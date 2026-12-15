import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'
import { ExecutionDomainMetadataOwner } from './execution-domain-metadata-owner.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import type { ExecutionControlContext } from './execution-control-dispatch.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'

const directories:string[]=[],stores:ExecutionPlatformState[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const s of stores.splice(0))s.close();for(const d of directories.splice(0))fs.rmSync(d,{recursive:true,force:true})})
const id=(n:number)=>n.toString(16).padStart(64,'0')
function fixture(count=2,maximum=4096) {
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-metadata-owner-')))
  directories.push(directory);fs.chmodSync(directory,0o700)
  const [state,plans,gc]=['state','plans','domain-gc'].map(n=>path.join(directory,n))
  for(const d of [state,plans,gc])fs.mkdirSync(d,{mode:0o700})
  const profile={database_bytes:16777216,journal_bytes:33554432,record_bytes:32768,records:4096,
    transaction_bytes:1048576,transaction_records:64,cache_bytes:1048576,busy_ms:100}
  const limits=new Map(Array.from({length:count},(_,n)=>[id(n),{memory_bytes:1000,pids:10}]))
  ExecutionPlatformState.initialize(state,profile,[],()=>{})
  const store=new ExecutionPlatformState(state,profile,()=>{});stores.push(store)
  const entries=[...limits].map(([instance_id,limit])=>({kind:'instance' as const,key:instance_id,before:null,after:{instance_id,limit}}))
  for(let start=0;start<entries.length;start+=64)store.commit(entries.slice(start,start+64))
  const ledger=new SqliteExecutionResourceLedger(store,{memory_bytes:2000,pids:30},limits,[])
  let domains=new SqliteExecutionDomainRegistry(store,ledger),current=true
  const context:ExecutionControlContext={uid:62001,peer:{pid:123,parent:1,owner:'62001',started:'original',executable:'/fixed/node'},
    owner:{instance_id:id(0),runtime_id:'a'.repeat(64)},connection_id:'original',isCurrent:()=>current}
  const backend={qualifyRetirement:vi.fn(async(_r:ExecutionDomainRecord)=>({sha256:'f'.repeat(64),absent:['deletion-source']})),
    assertRetirementQuiescent:vi.fn((_r:ExecutionDomainRecord)=>{}),forgetRetired:vi.fn((_r:ExecutionDomainRecord)=>{})}
  const slots={snapshot:()=>({version:1 as const,slots:store.list('work_slot')}),persistenceBlocked:false}
  const dependencies={store,ledger,get domains(){return domains},slots,backend,assertOwner:vi.fn(()=>true as const),assertQuiescent:vi.fn(()=>true as const)}
  const configuration={directory:gc,plans,per_instance:4,maximum_records:maximum,control_slots:3,work_slots:4}
  const open=()=>new ExecutionDomainMetadataOwner(configuration,dependencies)
  const ready=(instance=id(0),execution='work'):ExecutionDomainRecord=>{
    const reserved=ledger.reserve({instance_id:instance,runtime_id:instance===id(0)?'a'.repeat(64):'b'.repeat(64)},execution,{memory_bytes:300,pids:3})
    if(reserved.status!=='reserved')throw Error('Expected original C')
    let r=domains.register(reserved.commitment);ledger.commit(reserved.commitment);r=domains.attachSandbox(r,'sandbox-'+r.domain_id)
    return domains.acceptReady({...r,state:'running',creation_settled:true,ownership_verified:true,isolation_verified:true,
      resource_limits_verified:true,resources_reclaimed:false,resource_floor:null})
  }
  const stop=(r:ExecutionDomainRecord)=>{
    const stopped=domains.confirmStopped({...r,state:'stopped',creation_settled:true,ownership_verified:true,isolation_verified:true,
      resource_limits_verified:true,resources_reclaimed:true,resource_floor:null})
    for(const role of ['domain','creation','create-receipt'])fs.writeFileSync(path.join(plans,role+'-'+r.domain_id+'.json'),'{}',{mode:0o600})
    return stopped
  }
  return {directory,state,plans,gc,store,ledger,get domains(){return domains},context,backend,dependencies,configuration,open,ready,stop,
    expire:()=>{current=false},reloadDomains:()=>{domains=new SqliteExecutionDomainRegistry(store,ledger)}}
}

describe.skipIf(process.platform==='win32')('Root metadata owner with real SQLite/files and explicit Native/actor seams',()=>{
  it('consumes only the authenticated original stopped domain and preserves sibling C',async()=>{
    const f=fixture(),original=f.stop(f.ready()),sibling=f.ready(id(1),'brother'),before=f.ledger.snapshot()
    await f.open().retire(f.context,original.domain_id)
    expect(f.store.read('domain',original.domain_id)).toBeNull();expect(f.store.read('domain',sibling.domain_id)).toEqual(sibling)
    expect(f.ledger.snapshot()).toEqual(before);expect(f.backend.qualifyRetirement).toHaveBeenCalledWith(original)
    expect(f.backend.forgetRetired).toHaveBeenCalledWith(original);expect(fs.readdirSync(f.gc)).toEqual([])
  })

  it.each(['foreign','old-runtime','missing','not-stopped','revoked'] as const)('refuses %s ACK before Native or file effects',async problem=>{
    const f=fixture(),original=problem==='not-stopped'?f.ready():f.stop(f.ready())
    const context={...f.context,owner:{...f.context.owner}}
    if(problem==='foreign')context.owner.instance_id=id(1)
    if(problem==='old-runtime')context.owner.runtime_id='b'.repeat(64)
    if(problem==='revoked')f.expire()
    await expect(f.open().retire(context,problem==='missing'?'unknown':original.domain_id)).rejects.toThrow()
    expect(f.backend.qualifyRetirement).not.toHaveBeenCalled();expect(f.store.read('domain',original.domain_id)).toEqual(original)
    expect(fs.readdirSync(f.gc)).toEqual([])
  })

  it('retains a durably stopped original whose actual C return was never confirmed',async()=>{
    const f=fixture(),ready=f.ready()
    vi.spyOn(f.ledger,'release').mockImplementationOnce(()=>{throw Error('original C unknown')})
    expect(()=>f.stop(ready)).toThrow('resource return failed')
    const original=f.store.read('domain',ready.domain_id)!;f.reloadDomains()
    await expect(f.open().retire(f.context,original.domain_id)).rejects.toThrow('NOT_READY')
    expect(f.backend.qualifyRetirement).not.toHaveBeenCalled();expect(f.store.read('commitment',ready.commitment_id)).not.toBeNull()
    expect(f.store.read('domain',ready.domain_id)).toEqual(original)
  })

  it('rechecks actual C and original peer after Native qualification yields',async()=>{
    for(const problem of ['C','peer']) {
      const f=fixture(),original=f.stop(f.ready()),owner=f.open()
      f.backend.qualifyRetirement.mockImplementationOnce(async()=>{
        if(problem==='peer')f.expire()
        else expect(f.ledger.reserve(original.owner,original.execution_id,{memory_bytes:100,pids:1}).status).toBe('reserved')
        return {sha256:'f'.repeat(64),absent:['deletion-source']}
      })
      await expect(owner.retire(f.context,original.domain_id)).rejects.toThrow()
      expect(f.store.read('domain',original.domain_id)).toEqual(original);expect(fs.readdirSync(f.gc)).toEqual([])
      expect(f.backend.forgetRetired).not.toHaveBeenCalled()
    }
  })

  it('resumes a saved intent before the first file removal exactly once while a sibling remains charged',async()=>{
    const f=fixture(),original=f.stop(f.ready()),sibling=f.ready(id(1),'brother')
    const before=f.ledger.snapshot(),owner=f.open()
    vi.spyOn(PrivateExecutionJournal.prototype,'confirmDurable').mockImplementationOnce(()=>{throw Error('cut before first removal')})
    await expect(owner.retire(f.context,original.domain_id)).rejects.toThrow('cut before first removal')
    expect(owner.pending(id(0))).toEqual([original])
    expect(fs.readdirSync(f.plans)).toHaveLength(3)
    expect(f.store.read('domain',original.domain_id)).toEqual(original)
    expect(f.backend.forgetRetired).not.toHaveBeenCalled()

    for(let i=0;i<2;i++){
      f.reloadDomains()
      await f.open().beforeCreate(id(0))
      expect(f.store.read('domain',original.domain_id)).toBeNull()
      expect(f.store.read('domain',sibling.domain_id)).toEqual(sibling)
      expect(f.ledger.snapshot()).toEqual(before)
      expect(f.backend.qualifyRetirement).toHaveBeenCalledOnce()
      expect(f.backend.forgetRetired).toHaveBeenCalledOnce()
      expect(f.backend.forgetRetired).toHaveBeenCalledWith(original)
      expect(fs.readdirSync(f.plans)).toEqual([])
      expect(fs.readdirSync(f.gc)).toEqual([])
    }
  })

  it('resumes only the original intent after interrupted deletion without reading a now-missing plan or repeating Native stop',async()=>{
    const f=fixture(),original=f.stop(f.ready()),owner=f.open(),unlink=fs.unlinkSync
    let failed=false
    const cut=vi.spyOn(fs,'unlinkSync').mockImplementation(file=>{
      if(!failed&&String(file)===path.join(f.plans,'domain-'+original.domain_id+'.json')){failed=true;unlink(file);throw Error('cut after unlink')}
      unlink(file)
    })
    await expect(owner.retire(f.context,original.domain_id)).rejects.toThrow('cut after unlink')
    expect(owner.pending(original.owner.instance_id)).toEqual([original]);cut.mockRestore()
    const resumed=f.open();await resumed.beforeCreate(original.owner.instance_id)
    expect(f.backend.qualifyRetirement).toHaveBeenCalledOnce();expect(f.store.read('domain',original.domain_id)).toBeNull()
    expect(resumed.pending(original.owner.instance_id)).toEqual([])
  })

  it('keeps a broken owner intent scoped while another instance can consume its own record',async()=>{
    const f=fixture(),a=f.stop(f.ready()),b=f.stop(f.ready(id(1),'brother'))
    fs.writeFileSync(path.join(f.gc,id(0)+'.json'),'broken',{mode:0o600})
    const owner=f.open()
    await expect(owner.beforeCreate(id(0))).rejects.toThrow()
    await owner.retire({...f.context,uid:62002,owner:b.owner},b.domain_id)
    expect(f.store.read('domain',a.domain_id)).toEqual(a);expect(f.store.read('domain',b.domain_id)).toBeNull()
  })

  it('serializes only metadata for one instance while a sibling proceeds',async()=>{
    const f=fixture(),a=f.stop(f.ready()),b=f.stop(f.ready(id(1),'brother')),owner=f.open();let finish!:()=>void
    f.backend.qualifyRetirement.mockImplementationOnce(()=>new Promise(resolve=>{finish=()=>resolve({sha256:'f'.repeat(64),absent:['deletion-source']})}))
    const first=owner.retire(f.context,a.domain_id)
    await vi.waitFor(()=>expect(f.backend.qualifyRetirement).toHaveBeenCalledOnce())
    await expect(owner.retire(f.context,a.domain_id)).rejects.toThrow('NOT_READY')
    await owner.retire({...f.context,uid:62002,owner:b.owner},b.domain_id)
    finish();await first
    expect(f.store.list('domain')).toEqual([])
  })

  it('requires original Core exit authority before consuming rows that had no ACK',async()=>{
    const f=fixture(),original=f.stop(f.ready()),owner=f.open()
    await expect(owner.afterCoreExit(id(0),()=>{throw Error('idle alone is insufficient')})).rejects.toThrow('idle alone')
    expect(f.backend.qualifyRetirement).not.toHaveBeenCalled()
    await owner.afterCoreExit(id(0),()=>true)
    expect(f.store.read('domain',original.domain_id)).toBeNull()
  })

  it('rejects asynchronous writer and creation-quiescence callbacks as authority',async()=>{
    const f=fixture(),original=f.stop(f.ready()),owner=f.open()
    f.dependencies.assertOwner.mockReturnValueOnce(Promise.resolve(true) as never)
    await expect(owner.retire(f.context,original.domain_id)).rejects.toThrow('NOT_READY')
    f.dependencies.assertQuiescent.mockReturnValueOnce(Promise.resolve(true) as never)
    await expect(owner.retire(f.context,original.domain_id)).rejects.toThrow('NOT_READY')
    expect(f.store.read('domain',original.domain_id)).toEqual(original)
  })

  it('counts each registered personal installation and its fixed records without requiring an entire pool',()=>{
    const f=fixture(2),{directory,plans,per_instance}=f.configuration
    const open=(maximum_records:number)=>new ExecutionDomainMetadataOwner(
      {directory,plans,per_instance,maximum_records,personal:true},f.dependencies)
    expect(()=>open(36)).not.toThrow()
    expect(()=>open(35)).toThrow('NOT_READY')
    expect(()=>open(0)).toThrow('NOT_READY')
  })

  it('preflights all 200 fixed budgets against the unchanged 4096 record profile',()=>{
    expect(()=>fixture(200).open()).not.toThrow()
    expect(()=>fixture(201).open()).toThrow('NOT_READY')
    expect(()=>fixture(200,1024).open()).toThrow('NOT_READY')
    // Unregistered old owners can leave one settled Core row per fixed control position.
    expect(()=>fixture(1,44).open()).toThrow('NOT_READY')
  })
})
