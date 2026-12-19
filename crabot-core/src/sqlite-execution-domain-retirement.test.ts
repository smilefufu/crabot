import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'
import type { ExecutionDomainRecord, ExecutionDomainEvidence } from './execution-domain-types.js'
import type { ExecutionPlatformStoreLimits } from './execution-platform-state-types.js'
import type { LinuxExecutionResourceSlot } from './execution-opensandbox-types.js'

// Real SQLite, ledger and domain projections. Full Native/backend/file retirement is a separate GC-owner qualification.
const directories:string[]=[],stores:ExecutionPlatformState[]=[]
const uuid=(n:number)=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0')
const limits=new Map(['a','b'].map(instance_id=>[instance_id,{memory_bytes:1000,pids:10}]))
const baselines=['a','b'].flatMap((instance_id,i)=>[
  {baseline_id:instance_id+'-control',instance_id,resources:{memory_bytes:100,pids:2}},
  {baseline_id:uuid(i+1),instance_id,resources:{memory_bytes:100,pids:2}},
])
const profile:ExecutionPlatformStoreLimits={database_bytes:131072,journal_bytes:262144,record_bytes:8192,records:100,
  transaction_bytes:65536,transaction_records:20,cache_bytes:8192,busy_ms:20}
const evidence=(record:ExecutionDomainRecord,state:'running'|'stopped'):ExecutionDomainEvidence=>({...record,state,creation_settled:true,
  ownership_verified:true,isolation_verified:true,resource_limits_verified:true,resources_reclaimed:state==='stopped',resource_floor:null})
afterEach(()=>{
  vi.restoreAllMocks()
  for(const store of stores.splice(0))store.close()
  for(const directory of directories.splice(0))fs.rmSync(directory,{recursive:true,force:true})
})
function fixture() {
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-domain-consumption-')))
  directories.push(directory);fs.chmodSync(directory,0o700)
  ExecutionPlatformState.initialize(directory,profile,[
    ...[...limits].map(([instance_id,limit])=>({kind:'instance' as const,key:instance_id,before:null,after:{instance_id,limit}})),
    ...baselines.map(after=>({kind:'baseline' as const,key:after.baseline_id,before:null,after})),
  ],()=>{})
  const open=()=>{
    const store=new ExecutionPlatformState(directory,profile,()=>{});stores.push(store)
    const ledger=new SqliteExecutionResourceLedger(store,{memory_bytes:2000,pids:30},limits,baselines)
    return {store,ledger,domains:new SqliteExecutionDomainRegistry(store,ledger)}
  }
  const current=open()
  const ready=(instance='a',execution='work-'+instance)=>{
    const reserved=current.ledger.reserve({instance_id:instance,runtime_id:'runtime-'+instance},execution,{memory_bytes:300,pids:3})
    if(reserved.status!=='reserved')throw new Error('Expected original reservation')
    let record=current.domains.register(reserved.commitment);current.ledger.commit(reserved.commitment)
    record=current.domains.attachSandbox(record,'sandbox-'+record.domain_id)
    return current.domains.acceptReady(evidence(record,'running'))
  }
  const stopped=(instance='a')=>current.domains.confirmStopped(evidence(ready(instance),'stopped'))
  return {...current,directory,open,ready,stopped}
}

describe.skipIf(process.platform==='win32')('qualified stopped-domain SQL consumption',()=>{
  it('deletes only the full original row and publishes memory after SQL, preserving sibling C and platform B',()=>{
    const f=fixture(),original=f.stopped(),sibling=f.ready('b'),ledger=f.ledger.snapshot(),commit=f.store.commit.bind(f.store)
    const write=vi.spyOn(f.store,'commit').mockImplementation(changes=>{
      expect(changes).toEqual([{kind:'domain',key:original.domain_id,before:original,after:null}])
      expect(f.domains.snapshot().domains).toContainEqual(original)
      commit(changes)
      expect(f.store.read('domain',original.domain_id)).toBeNull()
      expect(f.domains.snapshot().domains).toContainEqual(original)
    })
    f.domains.consumeStoppedDomain(original)
    expect(write).toHaveBeenCalledOnce()
    expect(f.domains.snapshot().domains).toEqual([sibling]);expect(f.store.read('domain',sibling.domain_id)).toEqual(sibling)
    expect(f.ledger.snapshot()).toEqual(ledger);expect(f.domains.persistenceBlocked).toBe(false)
  })

  it.each(['owner','execution_id','commitment_id','sandbox_id','stop_requested'])('refuses a changed original %s before writes',field=>{
    const f=fixture(),original=f.stopped(),changed=structuredClone(original),commit=vi.spyOn(f.store,'commit')
    if(field==='owner')changed.owner={...changed.owner,runtime_id:'different'}
    else if(field==='execution_id')changed.execution_id='different'
    else if(field==='commitment_id')changed.commitment_id='different'
    else if(field==='sandbox_id')changed.sandbox_id='different'
    else changed.stop_requested=!changed.stop_requested
    expect(()=>f.domains.consumeStoppedDomain(changed)).toThrow(/Original stopped domain/)
    expect(commit).not.toHaveBeenCalled();expect(f.store.read('domain',original.domain_id)).toEqual(original)
    expect(f.domains.persistenceBlocked).toBe(false)
  })

  it('does not consume a ready domain or a forged stopped projection',()=>{
    const f=fixture(),original=f.ready(),commit=vi.spyOn(f.store,'commit')
    expect(()=>f.domains.consumeStoppedDomain(original)).toThrow(/Original stopped domain/)
    expect(()=>f.domains.consumeStoppedDomain({...original,state:'stopped'})).toThrow(/Original stopped domain/)
    expect(commit).not.toHaveBeenCalled();expect(f.ledger.snapshot().commitments).toHaveLength(1)
  })

  it('retains a durably stopped row when original resource return was not confirmed',()=>{
    const f=fixture(),original=f.ready()
    vi.spyOn(f.ledger,'release').mockImplementationOnce(()=>{throw new Error('fixture original return not confirmed')})
    expect(()=>f.domains.confirmStopped(evidence(original,'stopped'))).toThrow('resource return failed')
    const persisted=f.store.read('domain',original.domain_id)!
    expect(persisted.state).toBe('stopped');expect(f.store.read('commitment',original.commitment_id)).not.toBeNull()
    const restored=new SqliteExecutionDomainRegistry(f.store,f.ledger),commit=vi.spyOn(f.store,'commit')
    expect(()=>restored.consumeStoppedDomain(persisted)).toThrow(/Original stopped domain/)
    expect(commit).not.toHaveBeenCalled();expect(f.store.read('domain',original.domain_id)).toEqual(persisted)
  })

  it('does not consume while the original work-slot lease still awaits retirement',()=>{
    const f=fixture(),original=f.stopped()
    const slot:LinuxExecutionResourceSlot={baseline_id:uuid(1),instance_id:'a',
      parent:{parent:'crabot-work.slice',cgroup_path:'/crabot.slice/crabot-work.slice',memory_bytes:100,pids:2,nano_cpus:1000000000},
      identity:{boot_id:uuid(8),cgroup_inode:'8',invocation_id:'a'.repeat(32)},
      lease:{lease_id:uuid(9),domain_id:original.domain_id,owner:original.owner,execution_id:original.execution_id,
        commitment_id:original.commitment_id,resources:{memory_bytes:300,pids:3},state:'reclaiming',resource_floor:null}}
    f.store.commit([{kind:'work_slot',key:slot.baseline_id,before:null,after:slot}])
    const commit=vi.spyOn(f.store,'commit')
    expect(()=>f.domains.consumeStoppedDomain(original)).toThrow(/Original stopped domain/)
    expect(commit).not.toHaveBeenCalled();expect(f.store.read('work_slot',slot.baseline_id)).toEqual(slot)
    expect(f.store.read('domain',original.domain_id)).toEqual(original)
  })

  it('preserves a replacement row discovered after original qualification',()=>{
    const f=fixture(),original=f.stopped(),replacement={...original,sandbox_id:'replacement'}
    f.store.commit([{kind:'domain',key:original.domain_id,before:original,after:replacement}])
    const commit=vi.spyOn(f.store,'commit')
    expect(()=>f.domains.consumeStoppedDomain(original)).toThrow(/Original stopped domain/)
    expect(commit).not.toHaveBeenCalled();expect(f.store.read('domain',original.domain_id)).toEqual(replacement)
  })

  it('keeps the old memory row blocked after commit confirmation is lost, then observes absence on reopen',()=>{
    const f=fixture(),original=f.stopped();f.ready('b')
    const ledger=f.ledger.snapshot(),commit=f.store.commit.bind(f.store)
    vi.spyOn(f.store,'commit').mockImplementationOnce(changes=>{commit(changes);throw new Error('fixture confirmation lost after SQL commit')})
    expect(()=>f.domains.consumeStoppedDomain(original)).toThrow()
    expect(f.store.read('domain',original.domain_id)).toBeNull()
    expect(f.domains.snapshot().domains).toContainEqual(original);expect(f.domains.persistenceBlocked).toBe(true)
    expect(f.ledger.snapshot()).toEqual(ledger)
    f.store.close();const reopened=f.open(),write=vi.spyOn(reopened.store,'commit')
    expect(()=>reopened.domains.consumeStoppedDomain(original)).not.toThrow()
    expect(write).not.toHaveBeenCalled();expect(reopened.domains.snapshot().domains.some(row=>row.domain_id===original.domain_id)).toBe(false)
    expect(reopened.domains.snapshot().domains).toHaveLength(1)
    expect(reopened.ledger.used()).toEqual(f.ledger.used())
  })

  it('does not interpret a missing SQL row while the ledger projection still holds original work',()=>{
    const f=fixture(),original=f.stopped();f.domains.consumeStoppedDomain(original)
    const snapshot=f.ledger.snapshot()
    vi.spyOn(f.ledger,'snapshot').mockReturnValue({...snapshot,commitments:[{commitment_id:original.commitment_id,owner:original.owner,
      execution_id:original.execution_id,resources:{memory_bytes:300,pids:3},state:'unknown'}]})
    const commit=vi.spyOn(f.store,'commit')
    expect(()=>f.domains.consumeStoppedDomain(original)).toThrow(/Original stopped domain/)
    expect(commit).not.toHaveBeenCalled();expect(f.store.read('domain',original.domain_id)).toBeNull()
  })

  it('retains both projections when the transaction fails before commit',()=>{
    const f=fixture(),original=f.stopped()
    vi.spyOn(f.store,'commit').mockImplementationOnce(()=>{throw new Error('fixture transaction refused')})
    expect(()=>f.domains.consumeStoppedDomain(original)).toThrow()
    expect(f.store.read('domain',original.domain_id)).toEqual(original)
    expect(f.domains.snapshot().domains).toContainEqual(original);expect(f.domains.persistenceBlocked).toBe(true)
  })
})
