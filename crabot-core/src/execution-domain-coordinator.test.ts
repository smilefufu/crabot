import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { ExecutionDomainCoordinator, type ExecutionDomainBackend, type ExecutionDomainRecordCapacity } from './execution-domain-coordinator.js'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'
import { DurableExecutionDomainRegistry } from './durable-execution-domain-registry.js'
import { ExecutionResourceAdmission } from './execution-resource-admission.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { ExecutionControlContext } from './execution-control-dispatch.js'
import type { ExecutionControlCreateRequest } from './execution-control-types.js'
import type { ExecutionDomainEvidence, ExecutionDomainRecord } from './execution-domain-types.js'

const roots:string[]=[],admissions:ExecutionResourceAdmission[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const admission of admissions.splice(0))admission.close();for(const directory of roots.splice(0))fs.rmSync(directory,{recursive:true,force:true})})
const proof=(record:ExecutionDomainRecord,state:'running'|'stopped'='running'):ExecutionDomainEvidence=>({...record,state,creation_settled:true,ownership_verified:true,isolation_verified:true,resource_limits_verified:true,resources_reclaimed:state==='stopped',resource_floor:null})
function fixture(recordCapacity?:ExecutionDomainRecordCapacity,metadata?:ConstructorParameters<typeof ExecutionDomainCoordinator>[7],afterResourceReturn?:()=>void) {
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-domain-coordinator-')));roots.push(directory);fs.chmodSync(directory,0o700)
  DurableExecutionResourceLedger.initialize(directory);DurableExecutionDomainRegistry.initialize(directory)
  const ledger=new DurableExecutionResourceLedger(directory,{memory_bytes:1000,pids:10},new Map([['a',{memory_bytes:1000,pids:10}],['b',{memory_bytes:1000,pids:10}]]),32768)
  const domains=new DurableExecutionDomainRegistry(directory,ledger,32768),admission=new ExecutionResourceAdmission(ledger,8,4);admissions.push(admission)
  let current=true
  const context:ExecutionControlContext={uid:62001,peer:{pid:123,parent:1,owner:'62001',started:'boot:start',executable:'/opt/node'},owner:{instance_id:'a',runtime_id:'one'},connection_id:'connection',isCurrent:()=>current}
  const request:ExecutionControlCreateRequest={version:1,id:1,generation:'aeeb87be-cab1-45c1-a0d0-55da19ba751e',method:'create_domain',execution_id:'work',profile_id:'fixture',workspace_id:'default'}
  const create=vi.fn(async(_record:ExecutionDomainRecord)=>'sandbox-'+_record.domain_id)
  const releasePreparation=vi.fn()
  const backend:ExecutionDomainBackend={prepare:vi.fn(async()=>({resources:{memory_bytes:600,pids:1},releasePreparation,
    create:async(record:ExecutionDomainRecord,_remember:(id:string)=>ExecutionDomainRecord,begin:()=>void)=>{begin();return create(record)}})),observe:vi.fn(async record=>proof(record)),
    stop:vi.fn(async record=>proof(record,'stopped')),prepareResourceReturn:vi.fn(async record=>proof(record,'stopped')),
    write:vi.fn(async()=>{}),read:vi.fn(async()=>({chunks:[],next_offset:0,eof:false,exit_code:null})),retire:vi.fn(async()=>{})}
  const policy=vi.fn(async()=>({state:'ready' as const,reason_codes:[]}))
  const coordinator=new ExecutionDomainCoordinator(ledger,domains,admission,backend,policy,5000,recordCapacity,metadata,afterResourceReturn)
  return {directory,ledger,domains,admission,context,request,backend,policy,coordinator,create,releasePreparation,expire:()=>{current=false}}
}

describe.skipIf(process.platform==='win32')('durable real-backend dispatch ordering',()=>{
  it('rebalances only after original credits return and preserves a known stop if CPU verification fails',async()=>{
    const returned=vi.fn(()=>{expect(f.ledger.snapshot().commitments).toEqual([]);throw new Error('CPU readback unknown')})
    const f=fixture(undefined,undefined,returned)
    const original=await f.coordinator.create(f.context,f.request)
    const stopped=await f.coordinator.stop(f.context,original)
    expect(stopped.state).toBe('stopped');expect(returned).toHaveBeenCalledTimes(1)
    expect(f.backend.retire).toHaveBeenCalledWith(stopped)
    expect(await f.coordinator.status(f.context)).toEqual({state:'not_ready',reason_codes:['CONTROL_UNVERIFIED']})
    await expect(f.coordinator.create(f.context,{...f.request,execution_id:'another'})).rejects.toThrow('NOT_READY')
    expect(f.create).toHaveBeenCalledTimes(1);expect(f.ledger.snapshot().commitments).toEqual([])
  })

  it('does not let capacity housekeeping turn a never-dispatched failure into an unknown business execution',async()=>{
    const returned=vi.fn(()=>{throw new Error('CPU update unavailable')}),f=fixture(undefined,undefined,returned)
    vi.mocked(f.backend.prepare).mockResolvedValueOnce({resources:{memory_bytes:600,pids:1},releasePreparation:f.releasePreparation,
      create:async()=>{throw new ExecutionControlError('NOT_READY')}})
    await expect(f.coordinator.create(f.context,f.request)).rejects.toThrow('NOT_READY')
    expect(returned).toHaveBeenCalledTimes(1);expect(f.create).not.toHaveBeenCalled()
    expect(f.ledger.snapshot().commitments).toEqual([])
  })

  it('delegates an ACK only to the trusted metadata owner without stopping or replaying business',async()=>{
    const metadata={pending:()=>[],retire:vi.fn(async()=>{}),beforeCreate:vi.fn(async()=>{}),resume:vi.fn(async()=>{})}
    const f=fixture(undefined,metadata)
    await f.coordinator.retire(f.context,'original')
    expect(metadata.retire).toHaveBeenCalledWith(f.context,'original')
    expect(f.backend.prepare).not.toHaveBeenCalled();expect(f.backend.stop).not.toHaveBeenCalled()
    f.expire();await expect(f.coordinator.retire(f.context,'original')).rejects.toThrow('STALE_INSTANCE')
    expect(metadata.retire).toHaveBeenCalledOnce()
  })

  it('fails closed when this composition has no trusted metadata owner',async()=>{
    const f=fixture()
    await expect(f.coordinator.retire(f.context,'original')).rejects.toThrow('NOT_READY')
  })

  it('reserves record capacity before awaiting startup-intent recovery',async()=>{
    const releases:Array<()=>void>=[]
    const metadata={pending:()=>[],retire:vi.fn(async()=>{}),resume:vi.fn(async()=>{}),beforeCreate:vi.fn(()=>new Promise<void>(resolve=>{releases.push(resolve)}))}
    const f=fixture({per_instance:2,pending:()=>[]},metadata)
    const first=f.coordinator.create(f.context,{...f.request,execution_id:'first'})
    const second=f.coordinator.create(f.context,{...f.request,execution_id:'second'})
    const completed=Promise.allSettled([first,second])
    await expect(f.coordinator.create(f.context,{...f.request,execution_id:'third'})).rejects.toThrow('CAPACITY_WAIT')
    expect(f.backend.prepare).not.toHaveBeenCalled()
    f.expire()
    // Resolve both independent preparations; neither expired actor may reach business preparation.
    releases.forEach(resolve=>resolve())
    expect((await completed).every(result=>result.status==='rejected')).toBe(true)
    expect(f.backend.prepare).not.toHaveBeenCalled();expect(f.coordinator.hasWork('a')).toBe(false)
  })

  it('checks exact creation and retirement activity without blocking an unrelated sibling',async()=>{
    const f=fixture(),original=await f.coordinator.create(f.context,f.request)
    expect(f.coordinator.assertMetadataQuiescent(original)).toBe(true)
    let finish!:()=>void
    vi.mocked(f.backend.retire).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const closing=f.coordinator.stop(f.context,original)
    await vi.waitFor(()=>expect(f.backend.retire).toHaveBeenCalledOnce())
    expect(()=>f.coordinator.assertMetadataQuiescent(original)).toThrow('NOT_READY')
    expect(f.coordinator.assertMetadataQuiescent({...original,domain_id:'other',execution_id:'other'})).toBe(true)
    finish();await closing
    expect(f.coordinator.assertMetadataQuiescent(original)).toBe(true)
  })

  it('resumes already authorized metadata before reopening partially deleted backend materials',async()=>{
    const metadata={pending:()=>[],retire:vi.fn(async()=>{}),beforeCreate:vi.fn(async()=>{}),resume:vi.fn(async()=>{})}
    const f=fixture(undefined,metadata),original=await f.coordinator.create(f.context,f.request)
    await f.coordinator.stop(f.context,original)
    metadata.resume.mockImplementationOnce(async()=>{vi.spyOn(f.domains,'snapshot').mockReturnValue({version:1,domains:[]})})
    await f.coordinator.stopInstance('a',()=>{})
    expect(metadata.resume).toHaveBeenCalledWith('a');expect(f.backend.retire).toHaveBeenCalledOnce()
    expect(f.backend.stop).toHaveBeenCalledOnce()
  })

  it('keeps a qualified metadata-only failure separate while stopping other live work',async()=>{
    const metadata={pending:():ExecutionDomainRecord[]=>[],retire:vi.fn(async()=>{}),beforeCreate:vi.fn(async()=>{}),resume:vi.fn(async()=>{})}
    const f=fixture(undefined,metadata),original=await f.coordinator.create(f.context,f.request)
    const stopped=await f.coordinator.stop(f.context,original)
    await f.coordinator.create(f.context,{...f.request,execution_id:'second'})
    metadata.pending=()=>[stopped];metadata.resume.mockRejectedValueOnce(new Error('only original GC file failed'))
    vi.spyOn(console,'warn').mockImplementation(()=>{})
    await expect(f.coordinator.stopInstance('a',()=>{})).resolves.toBeUndefined()
    expect(f.backend.stop).toHaveBeenCalledTimes(2);expect(f.backend.retire).toHaveBeenCalledTimes(2)
    expect(f.domains.snapshot().domains.every(record=>record.state==='stopped')).toBe(true)
    expect(f.ledger.snapshot().commitments).toEqual([])
  })

  it('isolates stopped-record accumulation before resource or backend preparation',async()=>{
    const f=fixture({per_instance:4,pending:()=>[]})
    for(let i=0;i<4;i++) {
      const domain=await f.coordinator.create(f.context,{...f.request,execution_id:'finished-'+i})
      await f.coordinator.stop(f.context,domain)
    }
    expect(f.ledger.snapshot().commitments).toEqual([])
    await expect(f.coordinator.create(f.context,{...f.request,execution_id:'fifth'})).rejects.toThrow('CAPACITY_WAIT')
    expect(f.backend.prepare).toHaveBeenCalledTimes(4)
    const sibling={...f.context,uid:62002,owner:{instance_id:'b',runtime_id:'two'},connection_id:'sibling'}
    await expect(f.coordinator.create(sibling,{...f.request,execution_id:'sibling-work'})).resolves.toMatchObject({state:'ready',owner:sibling.owner})
    expect(f.domains.persistenceBlocked).toBe(false);expect(f.ledger.persistenceBlocked).toBe(false)
  })

  it('reports exhausted personal history once, without consuming or reclaiming any work',async()=>{
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
    const f=fixture({per_instance:2,personal:true,pending:()=>[]})
    for(let i=0;i<2;i++) {
      const domain=await f.coordinator.create(f.context,{...f.request,execution_id:'done-'+i})
      await f.coordinator.stop(f.context,domain)
    }
    for(let i=0;i<2;i++)await expect(f.coordinator.create(f.context,f.request)).rejects.toThrow('CAPACITY_WAIT')
    expect(warn).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/记录.*crabot-execution\.service.*正常停止/))
    expect(f.backend.prepare).toHaveBeenCalledTimes(2)
    expect(f.domains.snapshot().domains).toHaveLength(2)
  })

  it('reserves anonymous creation records before the first asynchronous turn',async()=>{
    const f=fixture({per_instance:4,pending:()=>[]})
    const pending=Array.from({length:4},(_,i)=>f.coordinator.create(f.context,{...f.request,execution_id:'parallel-'+i}))
    const completed=Promise.allSettled(pending)
    const denied=expect(f.coordinator.create(f.context,{...f.request,execution_id:'parallel-fifth'})).rejects.toThrow('CAPACITY_WAIT')
    f.expire();await denied
    const results=await completed
    expect(results.every(result=>result.status==='rejected')).toBe(true)
    expect(f.backend.prepare).not.toHaveBeenCalled();expect(f.ledger.snapshot().commitments).toEqual([])
  })

  it('counts pending retirement and domain rows once while keeping other instances independent',async()=>{
    const pending:Array<Pick<ExecutionDomainRecord,'domain_id'|'owner'>>=[]
    const f=fixture({per_instance:4,pending:()=>pending})
    for(let i=0;i<3;i++) {
      const domain=await f.coordinator.create(f.context,{...f.request,execution_id:'old-'+i})
      await f.coordinator.stop(f.context,domain);pending.splice(0,pending.length,domain)
    }
    pending.push({domain_id:'sibling-pending',owner:{instance_id:'b',runtime_id:'two'}})
    const fourth=await f.coordinator.create(f.context,{...f.request,execution_id:'fourth'});await f.coordinator.stop(f.context,fourth)
    await expect(f.coordinator.create(f.context,{...f.request,execution_id:'fifth'})).rejects.toThrow('CAPACITY_WAIT')
    expect(f.backend.prepare).toHaveBeenCalledTimes(4)
  })

  it('keeps a retirement whose SQL row is gone charged until its unique files and intent are complete',async()=>{
    const pending=[{domain_id:'pending-original',owner:{instance_id:'a',runtime_id:'one'}}]
    const f=fixture({per_instance:4,pending:()=>pending})
    for(let i=0;i<3;i++) {
      const domain=await f.coordinator.create(f.context,{...f.request,execution_id:'stopped-'+i})
      await f.coordinator.stop(f.context,domain)
    }
    await expect(f.coordinator.create(f.context,f.request)).rejects.toThrow('CAPACITY_WAIT')
    expect(f.backend.prepare).toHaveBeenCalledTimes(3);expect(f.ledger.snapshot().commitments).toEqual([])
    pending.pop()
    await expect(f.coordinator.create(f.context,f.request)).resolves.toMatchObject({state:'ready'})
  })

  it('returns an undispatched creation reservation after a failed preparation',async()=>{
    const f=fixture({per_instance:4,pending:()=>[]}),prepare=vi.mocked(f.backend.prepare).getMockImplementation()!
    vi.mocked(f.backend.prepare).mockRejectedValue(new Error('fixture preparation refused before any effects'))
    const results=await Promise.allSettled(Array.from({length:4},(_,i)=>f.coordinator.create(f.context,{...f.request,execution_id:'failed-'+i})))
    expect(results.every(result=>result.status==='rejected')).toBe(true)
    vi.mocked(f.backend.prepare).mockImplementation(prepare)
    await expect(f.coordinator.create(f.context,f.request)).resolves.toMatchObject({state:'ready'})
  })

  it('does not let one instance metadata observation failure block a healthy sibling',async()=>{
    const pending=vi.fn((instance:string)=>{if(instance==='a')throw new Error('fixture original intent is unreadable');return []})
    const f=fixture({per_instance:4,pending})
    await expect(f.coordinator.create(f.context,f.request)).rejects.toThrow('fixture original intent is unreadable')
    expect(f.backend.prepare).not.toHaveBeenCalled()
    const sibling={...f.context,uid:62002,owner:{instance_id:'b',runtime_id:'two'},connection_id:'sibling'}
    await expect(f.coordinator.create(sibling,{...f.request,execution_id:'sibling'})).resolves.toMatchObject({state:'ready',owner:sibling.owner})
    expect(pending.mock.calls.map(([instance])=>instance)).toEqual(['a','b'])
    expect(f.domains.persistenceBlocked).toBe(false);expect(f.ledger.persistenceBlocked).toBe(false)
  })

  it.each([0,1,3,129,NaN])('rejects an invalid trusted record capacity %s',per_instance=>{
    expect(()=>fixture({per_instance,pending:()=>[]})).toThrow('Finite domain record capacity required')
  })

  it('reserves through the original prepared Root capability while preserving domain owner and dispatch order',async()=>{
    const f=fixture(),reserve=f.ledger.reserve.bind(f.ledger),prepare=vi.mocked(f.backend.prepare).getMockImplementation()!
    const original=vi.fn(reserve)
    vi.mocked(f.backend.prepare).mockImplementation(async(context,request)=>({...await prepare(context,request),allocator:{reserve:original}}))
    vi.spyOn(f.ledger,'reserve').mockImplementation(()=>{throw new Error('Default allocator must not replace the original actor gate')})
    const domain=await f.coordinator.create(f.context,f.request)
    expect(domain.state).toBe('ready');expect(domain.owner).toEqual(f.context.owner);expect(domain.execution_id).toBe('work')
    expect(original).toHaveBeenCalledWith(f.context.owner,'work',{memory_bytes:600,pids:1})
    expect(f.ledger.snapshot().commitments[0]).toMatchObject({owner:f.context.owner,state:'committed'})
    expect(f.create).toHaveBeenCalledOnce()
  })

  it('does not create a lease or domain for a disconnected queued actor when capacity later returns',async()=>{
    const f=fixture(),reserve=f.ledger.reserve.bind(f.ledger),prepare=vi.mocked(f.backend.prepare).getMockImplementation()!
    const blocker=reserve({instance_id:'b',runtime_id:'other'},'blocker',{memory_bytes:600,pids:1})
    if(blocker.status!=='reserved')throw new Error('Expected original blocker')
    vi.mocked(f.backend.prepare).mockImplementation(async(context,request)=>({...await prepare(context,request),allocator:{reserve:(owner,execution,resources)=>{
      if(!context.isCurrent())throw new Error('Original actor disconnected')
      return reserve(owner,execution,resources)
    }}}))
    const pending=f.coordinator.create(f.context,f.request),rejected=expect(pending).rejects.toThrow('STALE_INSTANCE')
    await new Promise<void>(resolve=>setImmediate(resolve));f.expire()
    f.ledger.release(blocker.commitment,'not_dispatched');f.coordinator.notifyCapacityChanged();await rejected
    expect(f.domains.snapshot().domains).toEqual([]);expect(f.ledger.snapshot().commitments).toEqual([])
    expect(f.create).not.toHaveBeenCalled();expect(f.releasePreparation).toHaveBeenCalledOnce()
  })

  it('rechecks waiting work after separately confirmed Root capacity return without polling or changing its owner', async () => {
    const f = fixture(), held = f.ledger.reserve({ instance_id: 'b', runtime_id: 'other-root-owner' }, 'held', { memory_bytes: 600, pids: 1 })
    if (held.status !== 'reserved') throw new Error('Expected other Root reservation')
    const reserve = vi.spyOn(f.ledger, 'reserve'), pending = f.coordinator.create(f.context, f.request)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(reserve.mock.results.some(result => result.type === 'return' && result.value.status === 'capacity_wait')).toBe(true)
    f.ledger.release(held.commitment, 'not_dispatched')
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(f.create).not.toHaveBeenCalled()
    f.coordinator.notifyCapacityChanged()
    const domain = await pending
    expect(domain.state).toBe('ready');expect(domain.owner).toEqual(f.context.owner)
    expect(domain.execution_id).toBe(f.request.execution_id);expect(f.create).toHaveBeenCalledOnce()
    expect(f.ledger.used()).toEqual({ memory_bytes: 600, pids: 1 })
  })

  it('does not use an external capacity notification to admit waiting work after shutdown suspension', async () => {
    const f = fixture(), held = f.ledger.reserve({ instance_id: 'b', runtime_id: 'other-root-owner' }, 'held', { memory_bytes: 600, pids: 1 })
    if (held.status !== 'reserved') throw new Error('Expected other Root reservation')
    const pending = f.coordinator.create(f.context, f.request)
    const rejected = expect(pending).rejects.toThrow('CAPACITY_WAIT')
    await new Promise<void>(resolve => setImmediate(resolve))
    f.coordinator.suspendAdmission();f.ledger.release(held.commitment, 'not_dispatched')
    f.coordinator.notifyCapacityChanged()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(f.domains.snapshot().domains).toEqual([])
    f.admission.close();await rejected
    expect(f.create).not.toHaveBeenCalled();expect(f.ledger.used()).toEqual({ memory_bytes: 0, pids: 0 })
  })

  it('keeps old external-domain cleanup available after new external admission is refused', async () => {
    const f = fixture()
    const original = await f.coordinator.create(f.context, { ...f.request, profile_id: 'worker-terminal-v1' })
    f.expire()
    const restricted: ExecutionDomainBackend = { ...f.backend, prepare: async (context, request) => {
      if (request.profile_id === 'worker-terminal-v1') throw new Error('external preparation disabled')
      return f.backend.prepare(context, request)
    } }
    const controller = new ExecutionDomainCoordinator(f.ledger, f.domains, f.admission, restricted, f.policy, 5000)
    const current = { ...f.context, owner: { instance_id: 'a', runtime_id: 'replacement' }, isCurrent: () => true }
    vi.mocked(f.backend.prepare).mockImplementation(async () => ({ resources: { memory_bytes: 200, pids: 1 },
      releasePreparation: f.releasePreparation, create: async (record, _remember, begin) => { begin(); return 'sandbox-' + record.domain_id } }))
    const brother = await controller.create({ ...current, owner: { instance_id: 'b', runtime_id: 'brother' } },
      { ...f.request, execution_id: 'brother', profile_id: 'builtin' })
    await expect(controller.create(current, { ...f.request, execution_id: 'new-external', profile_id: 'worker-terminal-v1' })).rejects.toThrow()
    expect(f.backend.prepare).toHaveBeenCalledTimes(2)
    vi.mocked(f.backend.stop).mockRejectedValueOnce(new Error('original exit unknown'))
    await expect(controller.stop(current, original)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.ledger.used()).toEqual({ memory_bytes: 800, pids: 2 })
    expect((await controller.findDomain(original.domain_id))?.state).toBe('unknown')
    expect((await controller.stop(current, original)).state).toBe('stopped')
    expect(f.ledger.used()).toEqual({ memory_bytes: 200, pids: 1 })
    expect((await controller.findDomain(brother.domain_id))?.state).toBe('ready')
    expect((await controller.create(current, { ...f.request, execution_id: 'reused', profile_id: 'builtin' })).state).toBe('ready')
    expect(f.ledger.used()).toEqual({ memory_bytes: 400, pids: 2 })
  })

  it('keeps one original Codex domain per Worker across parallel preparation and Core replacement', async () => {
    const f = fixture()
    const worker = 'w-22222222-2222-4222-8222-222222222222'
    const request = { ...f.request, profile_id: 'worker-codex-v1',
      task_workspace: { layout: 'default_task' as const, worker_id: worker, device: '4', inode: '12' } }
    const id = (incarnation: string) => 'worker-codex-' + worker + '-' + incarnation
    const first = { ...request, execution_id: id('00000000-0000-4000-8000-000000000001') }
    const next = { ...request, execution_id: id('00000000-0000-4000-8000-000000000002') }
    let claimed!: (domainId: string) => void
    vi.mocked(f.backend.prepare).mockImplementation(async () => ({ resources: { memory_bytes: 200, pids: 1 },
      releasePreparation: f.releasePreparation,
      create: async (record, _remember, begin) => {
        begin()
        if (record.execution_id === first.execution_id && record.owner.instance_id === 'a') {
          return new Promise(resolve => { claimed = resolve })
        }
        return 'sandbox-' + record.domain_id
      },
    }))
    const pending = f.coordinator.create(f.context, first)
    await vi.waitFor(() => expect(claimed).toBeTypeOf('function'))
    await expect(f.coordinator.create(f.context, next)).rejects.toHaveProperty('code', 'CAPACITY_WAIT')
    const brother = await f.coordinator.create({ ...f.context, owner: { instance_id: 'b', runtime_id: 'one' } }, first)
    claimed('original-codex')
    const original = await pending

    const recovered = new DurableExecutionDomainRegistry(f.directory, f.ledger, 32768)
    const controller = new ExecutionDomainCoordinator(f.ledger, recovered, f.admission, f.backend, f.policy, 5000)
    const replacement = { ...f.context, owner: { instance_id: 'a', runtime_id: 'replacement' } }
    await expect(controller.create(replacement, next)).rejects.toHaveProperty('code', 'CAPACITY_WAIT')
    expect(f.ledger.used()).toEqual({ memory_bytes: 400, pids: 2 })
    await controller.stop(replacement, original)
    expect((await controller.create(replacement, next)).state).toBe('ready')
    expect(recovered.snapshot().domains.find(item => item.domain_id === brother.domain_id)?.owner.instance_id).toBe('b')
    expect(f.ledger.used()).toEqual({ memory_bytes: 400, pids: 2 })
  })

  it('closes new admission before handing already owned work to the shutdown drain',async()=>{
    const f=fixture()
    const active=await f.coordinator.create(f.context,f.request)
    f.coordinator.suspendAdmission()
    await expect(f.coordinator.create(f.context,{...f.request,execution_id:'after-shutdown-gate'})).rejects.toThrow('NOT_READY')
    expect(f.backend.prepare).toHaveBeenCalledOnce()
    expect(f.ledger.used()).toEqual({memory_bytes:600,pids:1})
    await f.coordinator.stopInstance('a',()=>{})
    expect(f.domains.snapshot().domains.find(row=>row.domain_id===active.domain_id)?.state).toBe('stopped')
    expect(f.ledger.used()).toEqual({memory_bytes:0,pids:0})
  })
  it('stops all original instance domains after Core authority is revoked, and leaves the brother unchanged', async () => {
    const f=fixture()
    vi.mocked(f.backend.prepare).mockImplementation(async()=>({resources:{memory_bytes:200,pids:1},releasePreparation:f.releasePreparation,
      create:async(record,_remember,begin)=>{begin();return 'sandbox-'+record.domain_id}}))
    const a1=await f.coordinator.create(f.context,f.request),a2=await f.coordinator.create(f.context,{...f.request,execution_id:'second'})
    const brother=await f.coordinator.create({...f.context,owner:{instance_id:'b',runtime_id:'one'}},{...f.request,execution_id:'brother'})
    f.expire()
    await f.coordinator.stopInstance('a',()=>{})
    expect(f.domains.snapshot().domains.filter(r=>r.owner.instance_id==='a').map(r=>r.state)).toEqual(['stopped','stopped'])
    expect(f.domains.snapshot().domains.find(r=>r.domain_id===brother.domain_id)?.state).toBe('ready')
    expect(f.backend.stop).toHaveBeenCalledTimes(2);expect(f.backend.retire).toHaveBeenCalledTimes(2)
    expect(f.ledger.used()).toEqual({memory_bytes:200,pids:1})
    expect(vi.mocked(f.backend.stop).mock.calls.map(([r])=>r.domain_id)).toEqual([a1.domain_id,a2.domain_id])
  })
  it('fences new work, waits late creation, then stops the original domain without replay', async () => {
    const f=fixture();let complete!:(sandbox:string)=>void
    f.create.mockImplementation(()=>new Promise(resolve=>{complete=resolve}))
    const creating=f.coordinator.create(f.context,f.request)
    await vi.waitFor(()=>expect(f.create).toHaveBeenCalledOnce())
    const stopping=f.coordinator.stopInstance('a',()=>{})
    await expect(f.coordinator.create(f.context,{...f.request,execution_id:'new'})).rejects.toThrow('NOT_READY')
    expect(f.backend.stop).not.toHaveBeenCalled()
    complete('late-original');await creating;await stopping
    expect(f.create).toHaveBeenCalledOnce();expect(f.backend.stop).toHaveBeenCalledOnce()
    expect(f.ledger.used()).toEqual({memory_bytes:0,pids:0})
  })
  it('does not report instance stop on unknown exit and still attempts its other owned domains', async () => {
    const f=fixture()
    vi.mocked(f.backend.prepare).mockImplementation(async()=>({resources:{memory_bytes:200,pids:1},releasePreparation:f.releasePreparation,
      create:async(record,_remember,begin)=>{begin();return 'sandbox-'+record.domain_id}}))
    await f.coordinator.create(f.context,f.request);await f.coordinator.create(f.context,{...f.request,execution_id:'second'})
    vi.mocked(f.backend.stop).mockRejectedValueOnce(new Error('original stop outcome unknown'))
    await expect(f.coordinator.stopInstance('a',()=>{})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.backend.stop).toHaveBeenCalledTimes(2);expect(f.ledger.used()).toEqual({memory_bytes:200,pids:1})
    expect(f.domains.snapshot().domains.map(r=>r.state)).toEqual(['unknown','stopped'])
  })
  it('shares one terminal retirement retry so duplicate stops cannot reclaim or clear a replacement concurrently',async()=>{
    const f=fixture(),record=await f.coordinator.create(f.context,f.request)
    vi.mocked(f.backend.retire).mockRejectedValueOnce(new Error('metadata pending'))
    await expect(f.coordinator.stop(f.context,record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.ledger.used()).toEqual({memory_bytes:0,pids:0})
    let finish!:()=>void
    const wait=new Promise<void>(resolve=>{finish=resolve})
    vi.mocked(f.backend.retire).mockClear().mockImplementation(async()=>wait)
    const first=f.coordinator.stop(f.context,record),second=f.coordinator.stop(f.context,record)
    try{expect(f.backend.retire).toHaveBeenCalledOnce()}finally{finish()}
    await Promise.all([first,second])
    expect(f.ledger.used()).toEqual({memory_bytes:0,pids:0})
  })
  it('returns only the current unstarted commitment when pure backend planning fails',async()=>{
    const f=fixture(),releasePreparation=vi.fn()
    const prepared={resources:{memory_bytes:600,pids:1},create:async()=>{throw new Error('pure plan rejected')},releasePreparation}
    vi.mocked(f.backend.prepare).mockResolvedValueOnce(prepared)
    await expect(f.coordinator.create(f.context,f.request)).rejects.toThrow()
    expect(f.ledger.used()).toEqual({memory_bytes:0,pids:0})
    expect(f.domains.snapshot().domains[0]).toMatchObject({state:'stopped',sandbox_id:null})
    expect(releasePreparation).toHaveBeenCalledOnce()
    expect(f.backend.stop).not.toHaveBeenCalled()
  })

  it('returns a preparation reservation when the original context expires before commitment',async()=>{
    const f=fixture(),releasePreparation=vi.fn()
    vi.mocked(f.backend.prepare).mockImplementationOnce(async()=>{
      f.expire()
      return {resources:{memory_bytes:600,pids:1},create:f.create,releasePreparation}
    })
    await expect(f.coordinator.create(f.context,f.request)).rejects.toThrow('STALE_INSTANCE')
    expect(releasePreparation).toHaveBeenCalledOnce();expect(f.create).not.toHaveBeenCalled()
    expect(f.ledger.used()).toEqual({memory_bytes:0,pids:0})
  })

  it('keeps the full commitment on real process exit without reclaimable-memory proof',async()=>{
    const f=fixture(),record=await f.coordinator.create(f.context,f.request)
    vi.mocked(f.backend.stop).mockResolvedValueOnce({...proof(record,'stopped'),resources_reclaimed:false})
    await expect(f.coordinator.stop(f.context,record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.ledger.used()).toEqual({memory_bytes:600,pids:1})
    expect(f.backend.retire).not.toHaveBeenCalled()
  })
  it('durably binds the original sandbox during stop and waits for actual exit before returning credit',async()=>{
    const f=fixture()
    f.create.mockRejectedValueOnce(new Error('lost reply'))
    await expect(f.coordinator.create(f.context,f.request)).rejects.toThrow('OUTCOME_UNKNOWN')
    const [original]=f.domains.snapshot().domains
    expect(original.sandbox_id).toBeNull()
    vi.mocked(f.backend.stop).mockImplementationOnce(async (record,remember)=>{
      expect(record.stop_requested).toBe(true)
      const attached=remember('original-sandbox')
      expect(JSON.parse(fs.readFileSync(path.join(f.directory,'execution-domains.json'),'utf8')).domains[0].sandbox_id).toBe('original-sandbox')
      expect(f.ledger.used()).toEqual({memory_bytes:600,pids:1})
      return {...proof(attached,'stopped'),resources_reclaimed:false}
    })
    await expect(f.coordinator.stop(f.context,original)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.ledger.used()).toEqual({memory_bytes:600,pids:1})
    expect(await f.coordinator.stop(f.context,original)).toMatchObject({sandbox_id:'original-sandbox',state:'stopped'})
    expect(f.ledger.used()).toEqual({memory_bytes:0,pids:0})
    expect(f.create).toHaveBeenCalledOnce()
  })
  it('retires kernel proof anchors only after durable stopped and exact resource return',async()=>{
    const f=fixture(),record=await f.coordinator.create(f.context,f.request)
    vi.mocked(f.backend.retire).mockImplementationOnce(async retired=>{
      expect(retired.state).toBe('stopped')
      expect(JSON.parse(fs.readFileSync(path.join(f.directory,'execution-domains.json'),'utf8')).domains[0].state).toBe('stopped')
      expect(f.ledger.used()).toEqual({memory_bytes:0,pids:0})
    })
    expect((await f.coordinator.stop(f.context,record)).state).toBe('stopped')
    expect(f.backend.retire).toHaveBeenCalledTimes(1)
  })
  it('keeps verified policy readiness during slot retirement failure and retries metadata without another DELETE',async()=>{
    const f=fixture(),record=await f.coordinator.create(f.context,f.request)
    vi.mocked(f.backend.retire).mockRejectedValueOnce(new Error('metadata cleanup failed'))
    await expect(f.coordinator.stop(f.context,record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.domains.snapshot().domains[0].state).toBe('stopped')
    expect(await f.coordinator.status(f.context)).toEqual({state:'ready',reason_codes:[]})
    expect(await f.coordinator.status({...f.context,owner:{instance_id:'b',runtime_id:'one'}})).toEqual({state:'ready',reason_codes:[]})
    expect((await f.coordinator.stop(f.context,record)).state).toBe('stopped')
    expect(f.backend.stop).toHaveBeenCalledTimes(1)
    expect(await f.coordinator.status(f.context)).toEqual({state:'ready',reason_codes:[]})
  })
  it('continues verified work in another slot of the same instance while terminal metadata is pending',async()=>{
    const f=fixture(),first=await f.coordinator.create(f.context,f.request)
    vi.mocked(f.backend.prepare).mockResolvedValueOnce({resources:{memory_bytes:300,pids:1},releasePreparation:f.releasePreparation,
      create:async(record,_remember,begin)=>{begin();return 'sandbox-'+record.domain_id}})
    const second=await f.coordinator.create(f.context,{...f.request,execution_id:'same-owner-live'})
    vi.mocked(f.backend.retire).mockRejectedValueOnce(new Error('old slot metadata pending'))
    await expect(f.coordinator.stop(f.context,first)).rejects.toThrow('OUTCOME_UNKNOWN')
    await f.coordinator.write(f.context,second,Buffer.from('continue'))
    expect(f.backend.write).toHaveBeenCalledWith(f.context,second,Buffer.from('continue'))
    expect(f.ledger.used()).toEqual({memory_bytes:300,pids:1})
  })
  it('retries a held return after reloading durable stopped without reissuing the stop operation',async()=>{
    const f=fixture(),record=await f.coordinator.create(f.context,f.request),rename=fs.renameSync
    const failingRename=vi.spyOn(fs,'renameSync').mockImplementation((source,target)=>{
      if(String(target).endsWith('/resource-commitments.json')&&JSON.parse(fs.readFileSync(source,'utf8')).commitments.length===0)throw new Error('synthetic resource return failure')
      return rename(source,target)
    })
    await expect(f.coordinator.stop(f.context,record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(JSON.parse(fs.readFileSync(path.join(f.directory,'execution-domains.json'),'utf8')).domains[0].state).toBe('stopped')
    expect(f.backend.retire).not.toHaveBeenCalled()
    failingRename.mockRestore()
    const ledger=new DurableExecutionResourceLedger(f.directory,{memory_bytes:1000,pids:10},new Map([['a',{memory_bytes:1000,pids:10}]]),32768)
    const domains=new DurableExecutionDomainRegistry(f.directory,ledger,32768),admission=new ExecutionResourceAdmission(ledger,8,4);admissions.push(admission)
    const recovered=new ExecutionDomainCoordinator(ledger,domains,admission,f.backend,f.policy,5000)
    expect(ledger.used()).toEqual({memory_bytes:600,pids:1})
    vi.mocked(f.backend.prepareResourceReturn).mockImplementationOnce(async actual=>{
      expect(ledger.used()).toEqual({memory_bytes:600,pids:1})
      return proof(actual,'stopped')
    })
    expect((await recovered.stop(f.context,record)).state).toBe('stopped')
    expect(ledger.used()).toEqual({memory_bytes:0,pids:0})
    expect(f.backend.stop).toHaveBeenCalledTimes(1);expect(f.backend.prepareResourceReturn).toHaveBeenCalledOnce();expect(f.backend.retire).toHaveBeenCalledOnce()
  })
  it('wakes another waiting instance after exact return even if terminal metadata cleanup fails',async()=>{
    const f=fixture(),record=await f.coordinator.create(f.context,f.request)
    const waiting=f.coordinator.create({...f.context,owner:{instance_id:'b',runtime_id:'one'}},{...f.request,execution_id:'brother'})
    vi.mocked(f.backend.retire).mockRejectedValueOnce(new Error('original metadata cleanup failed'))
    await expect(f.coordinator.stop(f.context,record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(await waiting).toMatchObject({owner:{instance_id:'b'},state:'ready'})
    expect(f.ledger.used()).toEqual({memory_bytes:600,pids:1})
  })
  it('durably registers and commits before invoking create, then requires actual full proof for ready',async()=>{
    const f=fixture()
    f.create.mockImplementationOnce(async record=>{
      expect(JSON.parse(fs.readFileSync(path.join(f.directory,'resource-commitments.json'),'utf8')).commitments[0].state).toBe('committed')
      expect(JSON.parse(fs.readFileSync(path.join(f.directory,'execution-domains.json'),'utf8')).domains[0]).toMatchObject({domain_id:record.domain_id,state:'preparing',sandbox_id:null})
      return 'sandbox-a'
    })
    const record=await f.coordinator.create(f.context,f.request)
    expect(record).toMatchObject({state:'ready',sandbox_id:'sandbox-a'})
    expect(f.ledger.used()).toEqual({memory_bytes:600,pids:1})
  })
  it('never dispatches after a domain persistence failure and retains the reservation',async()=>{
    const f=fixture(),rename=fs.renameSync
    vi.spyOn(fs,'renameSync').mockImplementation((source,target)=>{
      if(String(target).endsWith('/execution-domains.json'))throw new Error('synthetic domain store failure')
      return rename(source,target)
    })
    await expect(f.coordinator.create(f.context,f.request)).rejects.toThrow('SERVICE_UNAVAILABLE')
    expect(f.create).not.toHaveBeenCalled();expect(f.ledger.used()).toEqual({memory_bytes:600,pids:1})
    expect(await f.coordinator.status(f.context)).toEqual({state:'not_ready',reason_codes:['STORAGE_UNAVAILABLE']})
  })
  it('does not invoke backend work if policy or the process generation changes during preparation',async()=>{
    const f=fixture();vi.mocked(f.backend.prepare).mockImplementationOnce(async()=>{f.expire();return {resources:{memory_bytes:1,pids:1},create:f.create,releasePreparation:f.releasePreparation}})
    await expect(f.coordinator.create(f.context,f.request)).rejects.toThrow('STALE_INSTANCE')
    expect(f.create).not.toHaveBeenCalled();expect(f.ledger.used()).toEqual({memory_bytes:0,pids:0})
  })
  it('retains unknown creation and never retries the same execution implicitly',async()=>{
    const f=fixture();f.create.mockRejectedValueOnce(new Error('lost HTTP response'))
    await expect(f.coordinator.create(f.context,f.request)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.domains.snapshot().domains[0]).toMatchObject({state:'unknown',sandbox_id:null})
    expect(f.ledger.snapshot().commitments[0].state).toBe('unknown')
    await expect(f.coordinator.create(f.context,{...f.request,id:2})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.create).toHaveBeenCalledTimes(1)
  })
  it('persists a known environment ID before a later bridge setup failure',async()=>{
    const f=fixture()
    vi.mocked(f.backend.prepare).mockResolvedValueOnce({resources:{memory_bytes:600,pids:1},releasePreparation:f.releasePreparation,create:async(record,remember)=>{
      remember('known-before-bridge');throw new Error('bridge setup failed after create')
    }})
    await expect(f.coordinator.create(f.context,f.request)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.domains.snapshot().domains[0]).toMatchObject({sandbox_id:'known-before-bridge',state:'unknown'})
    expect(JSON.parse(fs.readFileSync(path.join(f.directory,'execution-domains.json'),'utf8')).domains[0].sandbox_id).toBe('known-before-bridge')
    expect(f.ledger.used()).toEqual({memory_bytes:600,pids:1})
  })
  it('attaches late create IDs to the original unknown domain and allows exact old-runtime cleanup',async()=>{
    const f=fixture();let finish!:(id:string)=>void
    f.create.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const pending=f.coordinator.create(f.context,f.request)
    await vi.waitFor(()=>expect(f.create).toHaveBeenCalledTimes(1))
    f.expire();f.coordinator.unknown(f.context,f.request);finish('late-sandbox')
    const record=await pending
    expect(record).toMatchObject({state:'unknown',sandbox_id:'late-sandbox'})
    const successor={...f.context,owner:{...f.context.owner,runtime_id:'two'},isCurrent:()=>true}
    const stopped=await f.coordinator.stop(successor,record)
    expect(stopped.state).toBe('stopped');expect(f.ledger.used()).toEqual({memory_bytes:0,pids:0})
  })
  it('persists a stop request before waiting for create and deletes only its original late domain once',async()=>{
    const f=fixture();let finish!:(id:string)=>void
    f.create.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const creating=f.coordinator.create(f.context,f.request)
    await vi.waitFor(()=>expect(f.create).toHaveBeenCalledTimes(1))
    const record=f.domains.snapshot().domains[0],stopping=f.coordinator.stop(f.context,record),again=f.coordinator.stop(f.context,record)
    expect(JSON.parse(fs.readFileSync(path.join(f.directory,'execution-domains.json'),'utf8')).domains[0].stop_requested).toBe(true)
    expect(f.backend.stop).not.toHaveBeenCalled()
    finish('late-sandbox');expect((await creating).state).not.toBe('ready')
    await stopping;await again
    expect(f.backend.stop).toHaveBeenCalledTimes(1)
    expect(f.ledger.used()).toEqual({memory_bytes:0,pids:0})
  })
  it('does not free a domain when the original creation can still finish',async()=>{
    const f=fixture();f.create.mockRejectedValueOnce(new Error('lost response'))
    await expect(f.coordinator.create(f.context,f.request)).rejects.toThrow()
    const record=f.domains.snapshot().domains[0]
    vi.mocked(f.backend.stop).mockResolvedValueOnce({...proof(record,'stopped'),creation_settled:false})
    await expect(f.coordinator.stop(f.context,record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.ledger.used()).toEqual({memory_bytes:600,pids:1});expect(f.domains.snapshot().domains[0].stop_requested).toBe(true)
  })
  it('rejects a foreign instance before delete/read/write or changing its stop intent',async()=>{
    const f=fixture(),record=await f.coordinator.create(f.context,f.request),foreign={...f.context,owner:{instance_id:'b',runtime_id:'one'}}
    await expect(f.coordinator.stop(foreign,record)).rejects.toThrow('UNAUTHORIZED')
    await expect(f.coordinator.read(foreign,record,0,10)).rejects.toThrow('UNAUTHORIZED')
    await expect(f.coordinator.write(foreign,record,Buffer.from('x'))).rejects.toThrow('UNAUTHORIZED')
    expect(f.backend.stop).not.toHaveBeenCalled();expect(f.backend.read).not.toHaveBeenCalled();expect(f.backend.write).not.toHaveBeenCalled()
    expect(f.domains.snapshot().domains[0].stop_requested).toBe(false)
  })
  it('rejects mismatched live evidence before input and retains the exact charge',async()=>{
    const f=fixture(),record=await f.coordinator.create(f.context,f.request)
    vi.mocked(f.backend.observe).mockResolvedValueOnce({...proof(record),sandbox_id:'foreign'})
    await expect(f.coordinator.write(f.context,record,Buffer.from('x'))).rejects.toThrow('NOT_READY')
    expect(f.backend.write).not.toHaveBeenCalled();expect(f.ledger.used()).toEqual({memory_bytes:600,pids:1})
    expect(f.domains.snapshot().domains[0].state).toBe('unknown')
  })
  it('cancels only a queued creation when capacity is unavailable, preserving the running sibling',async()=>{
    const f=fixture(),first=await f.coordinator.create(f.context,f.request),second={...f.request,id:2,execution_id:'second'}
    const pending=f.coordinator.create(f.context,second)
    await vi.waitFor(()=>expect(f.backend.prepare).toHaveBeenCalledTimes(2))
    f.coordinator.unknown(f.context,second)
    await expect(pending).rejects.toThrow('CAPACITY_WAIT')
    expect(f.create).toHaveBeenCalledTimes(1);expect(f.domains.snapshot().domains).toHaveLength(1)
    expect((await f.coordinator.findDomain(first.domain_id))!.state).toBe('ready')
    expect(f.ledger.used()).toEqual({memory_bytes:600,pids:1})
  })
  it('marks a lost response unknown after coordinator settlement without letting a duplicate request poison the original',async()=>{
    const f=fixture(),record=await f.coordinator.create(f.context,f.request),duplicate={...f.request,id:2}
    await expect(f.coordinator.create(f.context,duplicate)).rejects.toThrow('OUTCOME_UNKNOWN')
    f.coordinator.unknown(f.context,duplicate)
    expect((await f.coordinator.findDomain(record.domain_id))!.state).toBe('ready')
    f.coordinator.unknown(f.context,f.request)
    expect((await f.coordinator.findDomain(record.domain_id))!.state).toBe('unknown')
    expect(f.ledger.snapshot().commitments[0].state).toBe('unknown')
  })
})
