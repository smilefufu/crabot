import { describe, expect, it, vi } from 'vitest'
import { ExecutionResourceLedger } from './execution-resource-ledger.js'
import { ExecutionDomainRegistry } from './execution-domain-registry.js'
import type { ExecutionDomainEvidence, ExecutionDomainRecord, ExecutionDomainSnapshot } from './execution-domain-types.js'
import type { ExecutionResourceBaseline } from './execution-resource-types.js'

const owner = (instance_id='a',runtime_id='one')=>({instance_id,runtime_id})
const amount = {memory_bytes:100,pids:1}
function fixture(baselines: ExecutionResourceBaseline[] = []) {
  const ledger=new ExecutionResourceLedger({memory_bytes:1000,pids:10},new Map([['a',{memory_bytes:700,pids:7}],['b',{memory_bytes:700,pids:7}]]),undefined,baselines)
  let stored:ExecutionDomainSnapshot={version:1,domains:[]}
  const write=vi.fn((snapshot:ExecutionDomainSnapshot):true=>{stored=structuredClone(snapshot);return true})
  const domains=new ExecutionDomainRegistry(ledger,write)
  function reserve(name='one',instance='a',runtime='one') {
    const result=ledger.reserve(owner(instance,runtime),name,amount)
    if(result.status!=='reserved')throw new Error('Expected reservation')
    return result.commitment
  }
  function create(name='one',instance='a',runtime='one') {
    const commitment=reserve(name,instance,runtime),record=domains.register(commitment)
    ledger.commit(commitment)
    return domains.attachSandbox(record,'sandbox-'+record.domain_id)
  }
  return {ledger,domains,write,reserve,create,stored:()=>stored}
}
function evidence(record:ExecutionDomainRecord,overrides:Partial<ExecutionDomainEvidence>={}):ExecutionDomainEvidence {
  return {domain_id:record.domain_id,owner:{...record.owner},execution_id:record.execution_id,
    commitment_id:record.commitment_id,sandbox_id:record.sandbox_id,state:'running',creation_settled:true,
    ownership_verified:true,isolation_verified:true,resource_limits_verified:true,resources_reclaimed:overrides.state==='stopped',resource_floor:null,...overrides}
}

describe('owned execution domain records',()=>{
  it('requires a complete charged baseline proof, returning only the task increment', () => {
    const base = { baseline_id: 'slot-a', instance_id: 'a', resources: { memory_bytes: 50, pids: 1 } }
    const f = fixture([base]), record = f.create()
    const resource_floor = { baseline_id: 'slot-a', lease_id: 'f0000000-0000-4000-8000-000000000001',
      identity: { boot_id: 'b0000000-0000-4000-8000-000000000001', cgroup_inode: '101', invocation_id: '1'.repeat(32) },
      limit: { ...base.resources }, memory_current_bytes: 32 }
    expect(f.ledger.used()).toEqual({ memory_bytes: 150, pids: 2 })
    const stopped = evidence(record, { state: 'stopped', resource_floor })
    f.domains.confirmStopped(stopped);f.domains.confirmStopped(stopped)
    expect(f.ledger.used()).toEqual(base.resources)
  })

  it.each(['missing', 'unknown-base', 'other-owner', 'wrong-limit', 'over-base', 'inode-type', 'inode-overflow', 'extra-field', 'running'] as const)(
    'keeps the task charged on %s floor evidence', change => {
      const base = { baseline_id: 'slot-a', instance_id: 'a', resources: { memory_bytes: 50, pids: 1 } }
      if (change === 'other-owner') base.instance_id = 'b'
      const f = fixture([base]), record = f.create()
      const stopped = evidence(record, { state: 'stopped', resource_floor: {
        baseline_id: 'slot-a', lease_id: 'f0000000-0000-4000-8000-000000000001',
        identity: { boot_id: 'b0000000-0000-4000-8000-000000000001', cgroup_inode: '101', invocation_id: '1'.repeat(32) },
        limit: { ...base.resources }, memory_current_bytes: 32,
      } })
      const floor = stopped.resource_floor!
      if (change === 'missing') delete (stopped as Partial<ExecutionDomainEvidence>).resource_floor
      if (change === 'unknown-base') floor.baseline_id = 'missing'
      if (change === 'wrong-limit') floor.limit.pids++
      if (change === 'over-base') floor.memory_current_bytes = 51
      if (change === 'inode-type') Object.assign(floor.identity, { cgroup_inode: 101 })
      if (change === 'inode-overflow') floor.identity.cgroup_inode = '18446744073709551616'
      if (change === 'extra-field') Object.assign(floor, { released: true })
      if (change === 'running') stopped.state = 'running'
      expect(() => f.domains.confirmStopped(stopped)).toThrow()
      expect(f.ledger.snapshot().commitments).toHaveLength(1)
      expect(f.domains.snapshot().domains[0].state).toBe('preparing')
    })

  it('does not return a stopped domain commitment while its resource-reclamation proof is false',()=>{
    const {ledger,domains,create}=fixture(),record=create()
    expect(()=>domains.confirmStopped({...evidence(record,{state:'stopped'}),resources_reclaimed:false})).toThrow()
    expect(ledger.used()).toEqual(amount)
    expect(domains.snapshot().domains[0].state).not.toBe('stopped')
  })
  it('keeps the commitment when an older observer omits reclamation evidence',()=>{
    const {ledger,domains,create}=fixture(),record=create(),legacy=evidence(record,{state:'stopped'})
    delete (legacy as Partial<ExecutionDomainEvidence>).resources_reclaimed
    expect(()=>domains.confirmStopped(legacy)).toThrow('Invalid execution domain evidence')
    expect(ledger.used()).toEqual(amount)
  })
  it('binds a pending domain to a real reservation before commit and persists readiness only after full proof',()=>{
    const {domains,ledger,reserve,stored}=fixture(),commitment=reserve()
    const record=domains.register(commitment)
    expect(stored().domains[0]).toMatchObject({state:'preparing',sandbox_id:null})
    expect(()=>domains.attachSandbox(record,'before-commit')).toThrow('not committed')
    ledger.commit(commitment)
    const attached=domains.attachSandbox(record,'sandbox-one')
    expect(domains.acceptReady(evidence(attached)).state).toBe('ready')
    expect(stored().domains[0].state).toBe('ready')
  })

  it.each(['creation_settled','ownership_verified','isolation_verified','resource_limits_verified'] as const)('does not accept an unverified boundary: %s',field=>{
    const {domains,create,ledger}=fixture(),record=create()
    expect(()=>domains.acceptReady(evidence(record,{[field]:false}))).toThrow()
    expect(domains.snapshot().domains[0].state).toBe('preparing')
    expect(ledger.used()).toEqual(amount)
  })

  it('does not accept truthy strings or a resource commitment already marked unknown',()=>{
    const {domains,create,ledger}=fixture(),record=create()
    expect(()=>domains.acceptReady(evidence(record,{ownership_verified:'true' as any}))).toThrow('Invalid')
    ledger.markUnknown(record)
    expect(()=>domains.acceptReady(evidence(record))).toThrow('not verified')
  })

  it('retains stop intent across a late create response, unknown result and registry restart',()=>{
    const {domains,ledger,reserve,write,stored}=fixture(),commitment=reserve(),record=domains.register(commitment)
    ledger.commit(commitment)
    domains.requestStop(record)
    const late=domains.attachSandbox(record,'late-sandbox')
    expect(late).toMatchObject({state:'stopping',stop_requested:true})
    expect(()=>domains.acceptReady(evidence(late))).toThrow()
    domains.markUnknown(record)
    const recovered=new ExecutionDomainRegistry(ledger,write,stored())
    expect(recovered.snapshot().domains[0]).toMatchObject({state:'unknown',stop_requested:true,sandbox_id:'late-sandbox'})
    expect(()=>recovered.acceptReady(evidence(late))).toThrow()
    expect(ledger.used()).toEqual(amount)
  })

  it('does not free a missing environment while its creation may still finish late',()=>{
    const {domains,ledger,reserve}=fixture(),commitment=reserve(),record=domains.register(commitment)
    ledger.commit(commitment);domains.markUnknown(record)
    expect(()=>domains.confirmStopped(evidence(record,{state:'stopped',creation_settled:false}))).toThrow('not confirmed')
    expect(ledger.used()).toEqual(amount)
    expect(domains.confirmStopped(evidence(record,{state:'stopped'})).state).toBe('stopped')
    expect(ledger.used()).toEqual({memory_bytes:0,pids:0})
  })

  it('does not let forged identity or another sandbox proof stop/release siblings or replacements',()=>{
    const {domains,create,ledger}=fixture(),old=create('same'),replacement=create('same','a','replacement'),other=create('other','b')
    for(const bad of [
      evidence(old,{owner:owner('b')}),evidence(old,{owner:replacement.owner}),
      evidence(old,{execution_id:'other'}),evidence(old,{commitment_id:other.commitment_id}),
      evidence(old,{sandbox_id:other.sandbox_id}),
    ])expect(()=>domains.confirmStopped({...bad,state:'stopped'})).toThrow()
    expect(ledger.used()).toEqual({memory_bytes:300,pids:3})
    domains.confirmStopped(evidence(old,{state:'stopped'}))
    expect(ledger.used()).toEqual({memory_bytes:200,pids:2})
    expect(()=>domains.requestStop({...old,owner:replacement.owner})).toThrow()
  })

  it('persists stopped before returning the exact resource commitment and never revives a terminal record',()=>{
    const {domains,create,ledger,stored}=fixture(),record=create(),release=vi.spyOn(ledger,'release')
    release.mockImplementationOnce(reference=>{
      expect(stored().domains[0].state).toBe('stopped')
      expect(reference.commitment_id).toBe(record.commitment_id)
      return true
    })
    domains.confirmStopped(evidence(record,{state:'stopped'}))
    expect(()=>domains.acceptReady(evidence(record))).toThrow()
    expect(domains.markUnknown(record).state).toBe('stopped')
    expect(()=>domains.attachSandbox(record,'replacement-sandbox')).toThrow()
  })

  it('keeps resource charges if stopped cannot be persisted and freezes subsequent creation',()=>{
    const {domains,create,ledger,write,reserve}=fixture(),record=create()
    write.mockImplementationOnce(()=>{throw new Error('synthetic fsync failure')})
    expect(()=>domains.confirmStopped(evidence(record,{state:'stopped'}))).toThrow('admission is blocked')
    expect(ledger.used()).toEqual(amount)
    expect(()=>domains.register(reserve('next'))).toThrow('admission is blocked')
  })

  it('freezes new preparation if the resource return itself cannot be persisted',()=>{
    const {domains,create,ledger,reserve}=fixture(),record=create()
    vi.spyOn(ledger,'release').mockImplementationOnce(()=>{throw new Error('synthetic ledger failure')})
    expect(()=>domains.confirmStopped(evidence(record,{state:'stopped'}))).toThrow('resource return failed')
    expect(ledger.used()).toEqual(amount)
    expect(()=>domains.register(reserve('next'))).toThrow('admission is blocked')
  })

  it('does not use a Promise as a durable receipt or continue writing after detecting an invalid async store',async()=>{
    const {ledger,reserve}=fixture(),commitment=reserve(),writer=vi.fn(async()=>{throw new Error('synthetic async write failure')})
    const domains=new ExecutionDomainRegistry(ledger,writer as any)
    expect(()=>domains.register(commitment)).toThrow('admission is blocked')
    expect(domains.snapshot().domains).toEqual([])
    expect(()=>domains.register(commitment)).toThrow('admission is blocked')
    await Promise.resolve();await Promise.resolve()
    expect(writer).toHaveBeenCalledTimes(1)
    expect(ledger.used()).toEqual(amount)
  })

  it('rejects duplicate domain/execution/backend identities and invalid recovery snapshots',()=>{
    const {domains,ledger,create,reserve,write}=fixture(),first=create(),secondCommitment=reserve('two'),second=domains.register(secondCommitment)
    ledger.commit(secondCommitment)
    expect(()=>domains.attachSandbox(second,first.sandbox_id!)).toThrow('another domain')
    expect(()=>domains.attachSandbox(first,'changed-sandbox')).toThrow('replace')
    for(const snapshot of [
      {version:2,domains:[]},{version:1,domains:[first,first]},
      {version:1,domains:[{...first,state:'invented'}]},
      {version:1,domains:[{...first,commitment_id:'missing'}]},
    ])expect(()=>new ExecutionDomainRegistry(ledger,write,snapshot as any)).toThrow()
    const reserved=reserve('pending'),record=domains.register(reserved)
    expect(()=>domains.register(reserved)).toThrow('Duplicate')
    record.owner.instance_id='mutated'
    expect(domains.snapshot().domains.find(item=>item.execution_id==='pending')!.owner).toEqual(owner())
  })
})
