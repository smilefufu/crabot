import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionOpenSandboxBackend, type OpenSandboxResources } from './execution-opensandbox-backend.js'
import type { ExecutionResourceAllocator } from './execution-resource-admission.js'
import { ExecutionBridgeClient } from './execution-bridge-client.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { OpenSandboxCreationJournal } from './execution-opensandbox-creation.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import type { OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'
import type { ExecutionDomainEvidence, ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionControlContext } from './execution-control-dispatch.js'
import type { ExecutionControlCreateRequest } from './execution-control-types.js'

const roots:string[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true})})
function fixture(receiptBound=false, executionId='work') {
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-osb-backend-')));fs.chmodSync(directory,0o700);roots.push(directory)
  const record:ExecutionDomainRecord={domain_id:'70000000-0000-4000-8000-000000000001',owner:{instance_id:'a',runtime_id:'one'},execution_id:executionId,commitment_id:'commit',sandbox_id:null,state:'preparing',stop_requested:false}
  const sandbox='80000000-0000-4000-8000-000000000001'
  const binding={boot_id:'b0000000-0000-4000-8000-000000000001',core_id:'a'.repeat(64),server_pid:1402,server_start_ticks:'40120'}
  const role={parent:'crabot-work.slice',cgroup_path:'/crabot.slice/crabot-work.slice',memory_bytes:1024,nano_cpus:100000000,pids:32}
  const plan:OpenSandboxExecutionPlan={version:1,domain_id:record.domain_id,owner:record.owner,execution_id:record.execution_id,commitment_id:record.commitment_id,
    request_json:JSON.stringify({image:{uri:'sha256:'+'1'.repeat(64)},env:{CRABOT_BRIDGE_TOKEN:'a'.repeat(64)}}),workload_uid:62001,workload_gid:62001,roles:{work:{...role},auxiliary:{...role}}}
  const proof=(actual:ExecutionDomainRecord):ExecutionDomainEvidence=>({...actual,state:'running',creation_settled:false,ownership_verified:true,isolation_verified:true,resource_limits_verified:true,resources_reclaimed:false,resource_floor:null})
  const platform={createSandbox:vi.fn(async(_request:object)=>sandbox),deleteSandbox:vi.fn(async(_id:string)=>{}),
    container:vi.fn(async(_id:string)=>null),containers:vi.fn<[string],Promise<unknown[]>>(async()=>[]),sandboxContainers:vi.fn<[string],Promise<unknown[]>>(async()=>[]),close:vi.fn()}
  const prepared={resources:{memory_bytes:2048,pids:64},plan:vi.fn(()=>plan),materialize:vi.fn(async()=>{}),
    preparationSettled:vi.fn(()=>true),releasePreparation:vi.fn()}
  const originalObjects=()=>['work','auxiliary'].map((role,i)=>({Id:String(i+3).repeat(64),Image:'sha256:'+'1'.repeat(64),
    Config:{User:i?'':'62001:62001',Labels:{'crabot.domain_id':record.domain_id,'crabot.plan_sha256':createHash('sha256').update(JSON.stringify(plan)+'\n').digest('hex'),
      'crabot.instance_id':record.owner.instance_id,'crabot.runtime_id':record.owner.runtime_id,'crabot.commitment_id':record.commitment_id,
      [i?'opensandbox.io/egress-sidecar-for':'opensandbox.io/id']:sandbox}},
    HostConfig:{Privileged:false,CgroupParent:plan.roles[role as 'work'|'auxiliary'].parent,Memory:1024,MemorySwap:1024,NanoCpus:100000000,PidsLimit:32,RestartPolicy:{Name:'no',MaximumRetryCount:0}}}))
  const resources:OpenSandboxResources={prepare:vi.fn(async()=>prepared),
    inspect:vi.fn(async actual=>proof(actual)),inspectPreparation:vi.fn(async actual=>({...proof(actual),state:'stopped' as const})),disposePreparation:vi.fn(async()=>{}),
    verifySandboxObjects:vi.fn(async()=>originalObjects()),
    bridgeSocket:vi.fn(()=>'/private/domain/control.sock'),waitBridge:vi.fn(async()=>{}),verifyBridgePeer:vi.fn(async()=>{}),dispose:vi.fn(async()=>{}),reconcile:vi.fn(async()=>{}),
    reclaim:vi.fn(async actual=>({...proof(actual),state:'stopped' as const})),retire:vi.fn(async()=>{}),assertRetired:vi.fn(async()=>{})}
  const bridge={write:vi.fn(async()=>{}),read:vi.fn(async()=>({chunks:[],next_offset:0,eof:false,exit_code:null})),close:vi.fn()}
  const connect=vi.spyOn(ExecutionBridgeClient,'connect').mockResolvedValue(bridge as unknown as ExecutionBridgeClient)
  const captureServer=vi.fn(()=>binding)
  const unknown=vi.fn(),backend=new ExecutionOpenSandboxBackend(directory,platform as unknown as ExecutionOpenSandboxClient,resources,unknown,
    receiptBound?captureServer:undefined)
  let current=true
  const context:ExecutionControlContext={uid:62001,peer:{pid:123,parent:1,owner:'62001',started:'boot:start',executable:'/opt/node'},owner:record.owner,connection_id:'connection',isCurrent:()=>current}
  const request:ExecutionControlCreateRequest={version:1,id:1,generation:'90000000-0000-4000-8000-000000000001',method:'create_domain',execution_id:'work',profile_id:'fixture',workspace_id:'default'}
  const remember=vi.fn((id:string)=>{record.sandbox_id=id;return {...record}})
  const begin=vi.fn()
  const create=async()=>{const prepared=await backend.prepare(context,request);try{return await prepared.create(record,remember,begin)}finally{prepared.releasePreparation()}}
  const identity={domain_id:record.domain_id,owner:record.owner,execution_id:record.execution_id,
    commitment_id:record.commitment_id,plan_sha256:createHash('sha256').update(JSON.stringify(plan)+'\n').digest('hex')}
  const creationFile='creation-'+record.domain_id+'.json',receiptFile='create-receipt-'+record.domain_id+'.json'
  const persist=(phase:'preparing'|'prepared'|'dispatching'='dispatching')=>{
    PrivateExecutionJournal.initialize(directory,'domain-'+record.domain_id+'.json',plan)
    PrivateExecutionJournal.initialize(directory,creationFile,receiptBound?{version:2,...identity,phase,backend:binding}:{version:1,...identity,phase})
  }
  const persistReceipt=(value:Record<string,unknown>)=>PrivateExecutionJournal.initialize(directory,receiptFile,
    {version:1,...identity,backend:binding,sandbox_id:null,reason_code:null,...value})
  return {directory,record,sandbox,plan,proof,prepared,platform,resources,bridge,connect,unknown,backend,context,request,remember,begin,create,persist,
    persistReceipt,creationFile,receiptFile,binding,captureServer,originalObjects,expire:()=>{current=false}}
}

describe.skipIf(process.platform==='win32')('trusted OpenSandbox lifecycle assembly',()=>{
  function lateCreation() {
    const f=fixture(true);f.persist();f.persistReceipt({state:'created',sandbox_id:f.sandbox})
    f.record.state='stopped';f.record.stop_requested=true
    const file=path.join(f.directory,f.receiptFile)
    const saved=JSON.parse(fs.readFileSync(file,'utf8'))
    const phase=()=>JSON.parse(fs.readFileSync(path.join(f.directory,f.creationFile),'utf8')).phase
    return {...f,file,saved,phase}
  }
  it('retires the exact late receipt after settlement without attaching the ID to SQL or repeating deletion',async()=>{
    const f=lateCreation(),original=structuredClone(f.record)
    await expect(f.backend.retire(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
    await f.backend.retire(f.record,f.saved)
    expect(f.phase()).toBe('retired');expect(fs.existsSync(f.file)).toBe(false)
    await f.backend.retire(f.record,f.saved)
    expect(f.record).toEqual(original);expect(f.remember).not.toHaveBeenCalled()
    expect(f.platform.deleteSandbox).not.toHaveBeenCalled()
  })
  it('requires the same receipt when retrying between retirement and receipt removal',async()=>{
    const f=lateCreation()
    vi.mocked(f.resources.retire).mockRejectedValueOnce(new Error('interrupted'))
    await expect(f.backend.retire(f.record,f.saved)).rejects.toThrow('interrupted')
    expect(f.phase()).toBe('retired');expect(fs.existsSync(f.file)).toBe(true)
    await expect(f.backend.retire(f.record,{...f.saved,sandbox_id:f.record.domain_id})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(fs.existsSync(f.file)).toBe(true)
    await f.backend.retire(f.record,f.saved)
    expect(fs.existsSync(f.file)).toBe(false)
  })
  it.each(['missing receipt','missing plan','owner','server','id','attached','not stopped','unconfirmed'] as const)(
    'refuses %s before retiring a late creation',async change=>{
      const f=lateCreation()
      if(change==='missing receipt')fs.unlinkSync(f.file)
      if(change==='missing plan')fs.unlinkSync(path.join(f.directory,'domain-'+f.record.domain_id+'.json'))
      if(change==='owner')f.saved.owner.runtime_id='replacement'
      if(change==='server')f.saved.backend.server_pid++
      if(change==='id')f.saved.sandbox_id=f.record.domain_id
      if(change==='attached')f.record.sandbox_id=f.sandbox
      if(change==='not stopped')f.record.stop_requested=false
      if(change==='unconfirmed')f.saved.state='accepted'
      await expect(f.backend.retire(f.record,f.saved)).rejects.toThrow()
      expect(f.phase()).toBe('dispatching');expect(f.resources.retire).not.toHaveBeenCalled()
      expect(fs.existsSync(f.file)).toBe(change!=='missing receipt')
    })

  async function metadataRetired() {
    const f=fixture(true);f.persist();f.persistReceipt({state:'created',sandbox_id:f.sandbox})
    f.record.state='stopped';f.record.sandbox_id=f.sandbox
    await f.backend.retire(f.record)
    vi.mocked(f.resources.retire).mockClear()
    return f
  }

  it('qualifies original retired metadata only through Native and both exact container observations, without stopping anything',async()=>{
    const f=await metadataRetired(),names=fs.readdirSync(f.directory),before=names.map(n=>fs.readFileSync(path.join(f.directory,n),'utf8'))
    const qualified=await f.backend.qualifyRetirement(f.record)
    expect(qualified).toEqual({sha256:expect.stringMatching(/^[a-f0-9]{64}$/),absent:['create-receipt','deletion-source']})
    expect(f.resources.assertRetired).toHaveBeenCalledWith(f.record,f.plan)
    expect(f.platform.containers).toHaveBeenCalledWith(f.record.domain_id)
    expect(f.platform.sandboxContainers).toHaveBeenCalledWith(f.sandbox)
    expect(f.resources.retire).not.toHaveBeenCalled();expect(f.resources.reconcile).not.toHaveBeenCalled()
    expect(f.platform.createSandbox).not.toHaveBeenCalled();expect(f.platform.deleteSandbox).not.toHaveBeenCalled()
    expect(fs.readdirSync(f.directory)).toEqual(names)
    expect(names.map(n=>fs.readFileSync(path.join(f.directory,n),'utf8'))).toEqual(before)
  })

  it.each(['not-stopped','not-retired','receipt','Native','domain-container','id-container','missing-Native'] as const)(
    'retains %s without deleting metadata or issuing backend stop/create',async problem=>{
      const f=await metadataRetired()
      if(problem==='not-stopped')f.record.state='unknown'
      if(problem==='not-retired'){
        const journal=new PrivateExecutionJournal<any>(f.directory,f.creationFile,4096)
        journal.write({...journal.initial,phase:'dispatching'})
      }
      if(problem==='receipt')f.persistReceipt({state:'created',sandbox_id:f.sandbox})
      if(problem==='Native')vi.mocked(f.resources.assertRetired!).mockRejectedValueOnce(new ExecutionControlError('OUTCOME_UNKNOWN'))
      if(problem==='domain-container')f.platform.containers.mockResolvedValueOnce([{}])
      if(problem==='id-container')f.platform.sandboxContainers.mockResolvedValueOnce([{}])
      if(problem==='missing-Native')delete f.resources.assertRetired
      await expect(f.backend.qualifyRetirement(f.record)).rejects.toThrow()
      expect(fs.existsSync(path.join(f.directory,'domain-'+f.record.domain_id+'.json'))).toBe(true)
      expect(f.resources.retire).not.toHaveBeenCalled();expect(f.platform.createSandbox).not.toHaveBeenCalled();expect(f.platform.deleteSandbox).not.toHaveBeenCalled()
    })

  it('never dispatches deletion before the exact original identities are durably saved',async()=>{
    const f=fixture(true);f.persist();f.persistReceipt({state:'created',sandbox_id:f.sandbox})
    f.record.stop_requested=true;f.record.sandbox_id=f.sandbox
    vi.spyOn(fs,'linkSync').mockImplementation(()=>{throw Error('source persistence failed')})
    await expect(f.backend.stop(f.record)).rejects.toThrow()
    expect(f.platform.deleteSandbox).not.toHaveBeenCalled()
    expect(f.resources.dispose).not.toHaveBeenCalled();expect(f.resources.reclaim).not.toHaveBeenCalled()
  })

  it('refuses to invent a deletion source from an empty first inventory',async()=>{
    const f=fixture(true);f.persist();f.persistReceipt({state:'created',sandbox_id:f.sandbox})
    f.record.stop_requested=true;f.record.sandbox_id=f.sandbox
    vi.mocked(f.resources.verifySandboxObjects).mockResolvedValueOnce([])
    await expect(f.backend.stop(f.record)).rejects.toThrow()
    expect(f.platform.deleteSandbox).not.toHaveBeenCalled();expect(f.resources.reclaim).not.toHaveBeenCalled()
  })

  it('preserves the same original source after deletion when reclamation fails, then rechecks full IDs on explicit retry',async()=>{
    const f=fixture(true);f.persist();f.persistReceipt({state:'created',sandbox_id:f.sandbox})
    f.record.stop_requested=true;f.record.sandbox_id=f.sandbox
    vi.mocked(f.resources.inspect).mockImplementation(async actual=>({...f.proof(actual),state:'stopped'}))
    const file=path.join(f.directory,'deletion-source-'+f.record.domain_id+'.json')
    f.platform.deleteSandbox.mockImplementation(async()=>{expect(JSON.parse(fs.readFileSync(file,'utf8')).objects).toHaveLength(2)})
    vi.mocked(f.resources.reclaim).mockRejectedValueOnce(new ExecutionControlError('CAPACITY_WAIT'))
    await expect(f.backend.stop(f.record)).rejects.toThrow('CAPACITY_WAIT')
    const bytes=fs.readFileSync(file),inode=fs.statSync(file).ino
    vi.mocked(f.resources.verifySandboxObjects).mockResolvedValueOnce([])
    await expect(f.backend.stop(f.record)).resolves.toMatchObject({state:'stopped',creation_settled:true})
    expect(f.platform.container.mock.calls.map(([id])=>id)).toEqual(['3'.repeat(64),'4'.repeat(64)])
    expect(fs.readFileSync(file)).toEqual(bytes);expect(fs.statSync(file).ino).toBe(inode)
  })

  it('does not infer an unattempted creation from missing files after a Backend reload',async()=>{
    const f=fixture(true);f.record.state='stopped'
    await expect(f.backend.qualifyRetirement(f.record)).rejects.toThrow()
    expect(f.resources.assertRetired).not.toHaveBeenCalled();expect(f.platform.createSandbox).not.toHaveBeenCalled()
  })

  it('uses only the current original owner knowledge for a creation that failed before writing any plan',async()=>{
    const f=fixture(true)
    f.prepared.plan.mockImplementationOnce(()=>{throw new ExecutionControlError('NOT_READY')})
    await expect(f.create()).rejects.toThrow('NOT_READY');f.record.state='stopped'
    const qualified=await f.backend.qualifyRetirement(f.record)
    expect(qualified.absent).toEqual(['domain','creation','create-receipt','deletion-source'])
    expect(f.resources.assertRetired).toHaveBeenCalledWith(f.record,null)
    expect(f.platform.createSandbox).not.toHaveBeenCalled();expect(fs.readdirSync(f.directory)).toEqual([])
    f.backend.forgetRetired(f.record)
    await expect(f.backend.qualifyRetirement(f.record)).rejects.toThrow('NOT_READY')
  })

  it('does not qualify a stopped-looking record while its original preparation producer is still active',async()=>{
    const f=fixture(true);let finish!:()=>void
    f.prepared.materialize.mockImplementationOnce(()=>new Promise<void>(resolve=>{finish=resolve}))
    const creating=f.create(),result=expect(creating).rejects.toThrow()
    await vi.waitFor(()=>expect(f.prepared.materialize).toHaveBeenCalledOnce())
    f.record.state='stopped'
    await expect(f.backend.qualifyRetirement(f.record)).rejects.toThrow('NOT_READY')
    expect(f.resources.assertRetired).not.toHaveBeenCalled()
    f.expire();finish();await result
    expect(f.platform.createSandbox).not.toHaveBeenCalled()
  })

  it('rechecks original producers and material after an asynchronous observation',async()=>{
    const f=await metadataRetired()
    f.platform.containers.mockImplementationOnce(async()=>{
      const journal=new PrivateExecutionJournal<any>(f.directory,f.creationFile,4096)
      journal.write({...journal.initial,phase:'dispatching'})
      return []
    })
    await expect(f.backend.qualifyRetirement(f.record)).rejects.toThrow()
    expect(f.platform.deleteSandbox).not.toHaveBeenCalled();expect(f.resources.retire).not.toHaveBeenCalled()
  })

  it('keeps the Root allocation capability in memory and out of persisted plans and workload requests',async()=>{
    const f=fixture(),allocator:ExecutionResourceAllocator={reserve:vi.fn(()=>({status:'capacity_wait',scope:'platform'}))}
    Object.assign(f.prepared,{allocator})
    const prepared=await f.backend.prepare(f.context,f.request)
    expect(prepared.allocator).toBe(allocator)
    await f.create()
    const saved=JSON.parse(fs.readFileSync(path.join(f.directory,'domain-'+f.record.domain_id+'.json'),'utf8'))
    expect(saved).not.toHaveProperty('allocator');expect(f.platform.createSandbox.mock.calls[0][0]).not.toHaveProperty('allocator')
    expect(allocator.reserve).not.toHaveBeenCalled()
  })

  it('certifies a boot-retained object only from the original completed creation',()=>{
    const f=fixture(true),boot='b0000000-0000-4000-8000-000000000002'
    f.persist()
    const journal=new OpenSandboxCreationJournal(f.directory,f.plan)
    const record={...f.record,state:'unknown' as const,sandbox_id:f.sandbox}
    expect(()=>journal.verifyOriginalForBoot(record,boot,f.binding.core_id)).toThrow('OUTCOME_UNKNOWN')
    f.persistReceipt({state:'created',sandbox_id:f.sandbox})
    expect(()=>journal.verifyOriginalForBoot(record,boot,f.binding.core_id)).not.toThrow()
    expect(()=>journal.verifyOriginalForBoot(record,f.binding.boot_id,f.binding.core_id)).toThrow('OUTCOME_UNKNOWN')
    expect(()=>journal.verifyOriginalForBoot(record,boot,'b'.repeat(64))).toThrow('OUTCOME_UNKNOWN')
    expect(()=>journal.verifyOriginalForBoot({...record,sandbox_id:null},boot,f.binding.core_id)).toThrow('OUTCOME_UNKNOWN')
  })

  it('requires a matching durable creation receipt before publishing ready or attaching the HTTP ID',async()=>{
    const missing=fixture(true)
    await expect(missing.create()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(missing.remember).not.toHaveBeenCalled();expect(missing.connect).not.toHaveBeenCalled()
    const complete=fixture(true)
    complete.platform.createSandbox.mockImplementationOnce(async()=>{
      complete.persistReceipt({state:'created',sandbox_id:complete.sandbox})
      return complete.sandbox
    })
    await expect(complete.create()).resolves.toBe(complete.sandbox)
    expect(complete.remember).toHaveBeenCalledOnce()
  })

  it.each([
    'worker-terminal-10000000-0000-4000-8000-000000000001',
    'worker-codex-w-10000000-0000-4000-8000-000000000001-20000000-0000-4000-8000-000000000002',
  ])('closes retained %s from its original persisted plan and receipt', async executionId => {
    const f = fixture(true, executionId)
    f.persist()
    f.persistReceipt({ state: 'created', sandbox_id: f.sandbox })
    f.record.stop_requested = true
    vi.mocked(f.resources.inspect).mockImplementation(async actual => ({ ...f.proof(actual), state: 'stopped' }))
    const result = await f.backend.stop(f.record, f.remember)
    expect(result).toMatchObject({ execution_id: executionId, sandbox_id: f.sandbox, state: 'stopped', creation_settled: true })
    expect(f.platform.deleteSandbox).toHaveBeenCalledWith(f.sandbox)
    expect(f.resources.prepare).not.toHaveBeenCalled()
    expect(f.platform.createSandbox).not.toHaveBeenCalled()
  })

  it('attaches the original durable ID after a lost reply only during stop and checks the objects before deletion',async()=>{
    const f=fixture(true)
    f.platform.createSandbox.mockImplementationOnce(async()=>{
      f.persistReceipt({state:'created',sandbox_id:f.sandbox})
      throw new Error('controlled lost response')
    })
    await expect(f.create()).rejects.toThrow('controlled lost response')
    expect(f.remember).not.toHaveBeenCalled()
    await f.backend.observe(f.record)
    expect(f.remember).not.toHaveBeenCalled()
    f.record.stop_requested=true
    vi.mocked(f.resources.inspect).mockImplementation(async actual=>({...f.proof(actual),state:'stopped'}))
    let checked=false
    vi.mocked(f.resources.verifySandboxObjects).mockImplementation(async actual=>{
      expect(f.remember).toHaveBeenCalledWith(f.sandbox)
      expect(actual.sandbox_id).toBe(f.sandbox)
      checked=true
      return f.originalObjects()
    })
    f.platform.deleteSandbox.mockImplementation(async()=>{expect(checked).toBe(true)})
    expect(await f.backend.stop(f.record,f.remember)).toMatchObject({sandbox_id:f.sandbox,state:'stopped',creation_settled:true})
    expect(f.platform.deleteSandbox).toHaveBeenCalledOnce()
    expect(f.platform.createSandbox).toHaveBeenCalledOnce()
  })

  it('closes a dispatch with no acceptance only under durable original stop intent',async()=>{
    const f=fixture(true);f.persist()
    const receipt=path.join(f.directory,f.receiptFile)
    expect(await f.backend.observe(f.record)).toMatchObject({creation_settled:false})
    expect(fs.existsSync(receipt)).toBe(false)
    expect(await f.backend.stop(f.record,f.remember)).toMatchObject({creation_settled:false})
    expect(fs.existsSync(receipt)).toBe(false)
    f.record.stop_requested=true
    expect(await f.backend.stop(f.record,f.remember)).toMatchObject({creation_settled:true,state:'stopped',sandbox_id:null})
    expect(JSON.parse(fs.readFileSync(receipt,'utf8'))).toMatchObject({state:'closed_before_acceptance',sandbox_id:null})
    expect(f.resources.disposePreparation).toHaveBeenCalledOnce();expect(f.platform.deleteSandbox).not.toHaveBeenCalled()
    f.record.state='stopped'
    await f.backend.retire(f.record)
    expect(JSON.parse(fs.readFileSync(path.join(f.directory,f.creationFile),'utf8')).phase).toBe('retired')
    expect(fs.existsSync(receipt)).toBe(false)
    expect(await f.backend.prepareResourceReturn(f.record)).toMatchObject({creation_settled:false,resources_reclaimed:false})
  })

  it('leaves accepted or mismatched original work unsettled without running a destructive operation',async()=>{
    const accepted=fixture(true);accepted.persist();accepted.record.stop_requested=true
    accepted.persistReceipt({state:'accepted',reason_code:'backend_outcome_unknown',sandbox_id:accepted.sandbox})
    expect(await accepted.backend.stop(accepted.record,accepted.remember)).toMatchObject({creation_settled:false})
    expect(accepted.remember).not.toHaveBeenCalled();expect(accepted.resources.reclaim).not.toHaveBeenCalled()
    const mismatched=fixture(true);mismatched.persist();mismatched.record.stop_requested=true
    mismatched.persistReceipt({state:'created',sandbox_id:mismatched.sandbox,backend:{}})
    await expect(mismatched.backend.stop(mismatched.record,mismatched.remember)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(mismatched.remember).not.toHaveBeenCalled();expect(mismatched.platform.deleteSandbox).not.toHaveBeenCalled()
  })

  it('reclaims a rolled-back create only after checking the two original object identities',async()=>{
    const f=fixture(true);f.persist()
    f.persistReceipt({state:'rolled_back',reason_code:'backend_create_rolled_back',sandbox_id:f.sandbox})
    await expect(f.backend.stop(f.record,f.remember)).resolves.toMatchObject({creation_settled:false})
    expect(f.platform.sandboxContainers).not.toHaveBeenCalled()
    f.record.stop_requested=true
    await expect(f.backend.stop(f.record,f.remember)).resolves.toMatchObject({state:'stopped',creation_settled:true,sandbox_id:f.sandbox})
    expect(f.platform.sandboxContainers).toHaveBeenCalledWith(f.sandbox)
    expect(f.platform.containers).toHaveBeenCalledWith(f.record.domain_id)
    expect(f.resources.disposePreparation).toHaveBeenCalledOnce()
    expect(f.resources.disposePreparation).toHaveBeenCalledWith(f.record,f.plan,f.sandbox)
    expect(f.resources.reclaim).toHaveBeenCalledOnce()
    expect(f.platform.createSandbox).not.toHaveBeenCalled()
    expect(f.platform.deleteSandbox).not.toHaveBeenCalled()
    f.record.state='stopped'
    await expect(f.backend.prepareResourceReturn(f.record)).resolves.toMatchObject({state:'stopped',creation_settled:true})
    expect(f.platform.sandboxContainers).toHaveBeenCalledTimes(2)
    await f.backend.retire(f.record)
    expect(fs.existsSync(path.join(f.directory,f.receiptFile))).toBe(false)
  })

  it('passes the verified rollback identity to cleanup on the original already-bound domain',async()=>{
    const f=fixture(true);f.persist();f.record.stop_requested=true;f.record.sandbox_id=f.sandbox
    f.persistReceipt({state:'rolled_back',reason_code:'backend_create_rolled_back',sandbox_id:f.sandbox})
    await expect(f.backend.stop(f.record)).resolves.toMatchObject({state:'stopped',creation_settled:true,sandbox_id:f.sandbox})
    expect(f.resources.disposePreparation).toHaveBeenCalledOnce()
    expect(f.resources.disposePreparation).toHaveBeenCalledWith(f.record,f.plan,f.sandbox)
    expect(f.platform.deleteSandbox).not.toHaveBeenCalled()
  })

  it.each(['containers','sandboxContainers'] as const)('retains a rollback commitment while %s still lists an object',async method=>{
    const f=fixture(true);f.persist();f.record.stop_requested=true
    f.persistReceipt({state:'rolled_back',reason_code:'backend_create_rolled_back',sandbox_id:f.sandbox})
    f.platform[method].mockResolvedValueOnce([{id:'fixture-still-present'}])
    await expect(f.backend.stop(f.record,f.remember)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.remember).not.toHaveBeenCalled()
    expect(f.resources.disposePreparation).not.toHaveBeenCalled()
    expect(f.resources.reclaim).not.toHaveBeenCalled()
  })

  it('refuses dispatch if the verified Server changed during original preparation',async()=>{
    const f=fixture(true)
    f.captureServer.mockReturnValueOnce(f.binding).mockReturnValueOnce({...f.binding,server_start_ticks:'40121'})
    await expect(f.create()).rejects.toThrow('NOT_READY')
    expect(f.platform.createSandbox).not.toHaveBeenCalled()
    expect(JSON.parse(fs.readFileSync(path.join(f.directory,f.creationFile),'utf8')).phase).toBe('prepared')
  })

  it('keeps damaged or unverified receipts out of reclamation',async()=>{
    const f=fixture(true);f.persist();f.record.stop_requested=true
    f.persistReceipt({state:'rejected_before_effect',reason_code:'preflight_failed'})
    const fault=vi.spyOn(fs,'fsyncSync').mockImplementationOnce(()=>{throw new Error('controlled sync failure')})
    await expect(f.backend.stop(f.record,f.remember)).rejects.toThrow('controlled sync failure')
    expect(f.resources.reclaim).not.toHaveBeenCalled()
    fault.mockRestore()
    expect(await f.backend.stop(f.record,f.remember)).toMatchObject({creation_settled:true,sandbox_id:null,state:'stopped'})
    expect(f.platform.deleteSandbox).not.toHaveBeenCalled()

    const partial=fixture(true);partial.persist();partial.record.stop_requested=true
    fs.writeFileSync(path.join(partial.directory,partial.receiptFile),'{',{mode:0o600})
    await expect(partial.backend.stop(partial.record,partial.remember)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(partial.resources.reclaim).not.toHaveBeenCalled()
    expect(fs.readFileSync(path.join(partial.directory,partial.receiptFile),'utf8')).toBe('{')
  })

  it('keeps a valid created receipt when the objects no longer match the original sandbox',async()=>{
    const f=fixture(true);f.persist();f.record.stop_requested=true
    f.persistReceipt({state:'created',sandbox_id:f.sandbox})
    vi.mocked(f.resources.verifySandboxObjects).mockRejectedValueOnce(new Error('foreign objects'))
    await expect(f.backend.stop(f.record,f.remember)).rejects.toThrow('foreign objects')
    expect(f.platform.deleteSandbox).not.toHaveBeenCalled();expect(f.resources.reclaim).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(f.directory,f.receiptFile))).toBe(true)
  })

  it('retries receipt retirement only after the retired phase can be synchronized',async()=>{
    const f=fixture(true);f.persist();f.record.stop_requested=true;f.record.state='stopped'
    f.persistReceipt({state:'closed_before_acceptance'})
    const fsync=fs.fsyncSync
    const fault=vi.spyOn(fs,'fsyncSync').mockImplementation(fd=>{
      if(fs.fstatSync(fd).isDirectory())throw new Error('controlled retirement sync failure')
      return fsync(fd)
    })
    await expect(f.backend.retire(f.record)).rejects.toThrow('controlled retirement sync failure')
    expect(fs.existsSync(path.join(f.directory,f.receiptFile))).toBe(true)
    expect(f.resources.retire).not.toHaveBeenCalled()
    fault.mockRestore()
    await f.backend.retire(f.record)
    expect(f.resources.retire).toHaveBeenCalledOnce()
    expect(fs.existsSync(path.join(f.directory,f.receiptFile))).toBe(false)
  })

  it('reports a pending original work slot without printing backend details or repeating deletion',async()=>{
    const f=fixture(true)
    f.persist();f.record.stop_requested=true;f.record.state='stopped'
    f.persistReceipt({state:'closed_before_acceptance'})
    vi.mocked(f.resources.retire).mockRejectedValueOnce(new Error('private fixture response'))
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
    await expect(f.backend.retire(f.record)).rejects.toThrow('private fixture response')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stage=retire_slot code=OUTCOME_UNKNOWN'))
    expect(warn.mock.calls[0][0]).not.toContain('private fixture response')
    expect(fs.existsSync(path.join(f.directory,f.receiptFile))).toBe(true)
    expect(f.platform.deleteSandbox).not.toHaveBeenCalled()
  })

  it('reseals a durable stopped domain before a held credit return without platform deletion or business dispatch',async()=>{
    const f=fixture();f.persist('prepared');f.record.state='stopped';f.record.stop_requested=true
    expect(await f.backend.prepareResourceReturn(f.record)).toMatchObject({state:'stopped',creation_settled:true})
    expect(f.resources.reconcile).toHaveBeenCalledOnce();expect(f.resources.reclaim).toHaveBeenCalledOnce()
    expect(f.platform.deleteSandbox).not.toHaveBeenCalled();expect(f.platform.createSandbox).not.toHaveBeenCalled();expect(f.platform.containers).not.toHaveBeenCalled()
  })

  it('does not reseal an unconfirmed creator from a restored preparing stage',async()=>{
    const f=fixture();f.persist('preparing');f.record.state='stopped';f.record.stop_requested=true
    expect(await f.backend.prepareResourceReturn(f.record)).toMatchObject({state:'unknown',creation_settled:false,resources_reclaimed:false})
    expect(f.resources.reconcile).not.toHaveBeenCalled();expect(f.resources.reclaim).not.toHaveBeenCalled()
  })
  it('keeps a rejected preparation unknown if one mutating command may still be outstanding',async()=>{
    const f=fixture();f.prepared.preparationSettled.mockReturnValue(false)
    f.prepared.materialize.mockRejectedValueOnce(new Error('command outcome unknown'))
    await expect(f.create()).rejects.toThrow('command outcome unknown')
    expect(await f.backend.stop(f.record)).toMatchObject({state:'unknown',creation_settled:false})
    expect(f.resources.disposePreparation).not.toHaveBeenCalled();expect(f.resources.inspectPreparation).not.toHaveBeenCalled()
  })

  it('durably records the plan before resource preparation can change the OS',async()=>{
    const f=fixture()
    vi.mocked(f.resources.prepare).mockResolvedValueOnce({resources:{memory_bytes:2048,pids:64},plan:()=>f.plan,
      preparationSettled:()=>true,releasePreparation:()=>{},materialize:async()=>{
      expect(fs.existsSync(path.join(f.directory,'domain-'+f.record.domain_id+'.json'))).toBe(true)
      expect(JSON.parse(fs.readFileSync(path.join(f.directory,'creation-'+f.record.domain_id+'.json'),'utf8')).phase).toBe('preparing')
      expect(f.begin).toHaveBeenCalledOnce()
      throw new Error('preparation failed')
    }})
    await expect(f.create()).rejects.toThrow('preparation failed')
    expect(f.platform.createSandbox).not.toHaveBeenCalled()
  })
  it('distinguishes capacity rejection during preparation from capacity blocking the original stop',async()=>{
    const f=fixture(),warning=vi.spyOn(console,'warn').mockImplementation(()=>{})
    const capacity=new ExecutionControlError('CAPACITY_WAIT')
    capacity.message='private fixture data'
    f.prepared.materialize.mockRejectedValueOnce(capacity)
    await expect(f.create()).rejects.toBe(capacity)
    expect(f.platform.createSandbox).not.toHaveBeenCalled()

    const stopping:ExecutionDomainRecord={...f.record,state:'unknown',stop_requested:true}
    vi.mocked(f.resources.reclaim).mockRejectedValueOnce(capacity)
    await expect(f.backend.stop(stopping)).rejects.toBe(capacity)
    expect(warning).toHaveBeenCalledTimes(2)
    expect(warning).toHaveBeenNthCalledWith(1,expect.stringContaining(
      'domain='+f.record.domain_id+' stage=prepare_resources code=CAPACITY_WAIT'))
    expect(warning).toHaveBeenNthCalledWith(2,expect.stringContaining(
      'domain='+f.record.domain_id+' stage=reclaim_slot code=CAPACITY_WAIT'))
    for(const [message] of warning.mock.calls) {
      expect(message).toContain('辅助进程组')
      expect(message).not.toContain(capacity.message)
    }
  })
  it('does not inherit a prior unknown POST when a duplicate create collides with its journal',async()=>{
    const f=fixture();f.persist('dispatching')
    await expect(f.create()).rejects.toThrow()
    expect(await f.backend.stop(f.record)).toMatchObject({creation_settled:false})
    expect(f.resources.disposePreparation).not.toHaveBeenCalled()
    expect(f.platform.createSandbox).not.toHaveBeenCalled()
  })
  it('cleans only the original preparation after its local failure without a platform call or resource credit claim',async()=>{
    const f=fixture();f.prepared.materialize.mockRejectedValueOnce(new Error('mount failed'))
    await expect(f.create()).rejects.toThrow('mount failed')
    expect(await f.backend.stop(f.record)).toMatchObject({state:'stopped',creation_settled:true,resources_reclaimed:false})
    expect(f.resources.disposePreparation).toHaveBeenCalledWith(f.record,f.plan,undefined)
    expect(f.platform.containers).not.toHaveBeenCalled();expect(f.platform.deleteSandbox).not.toHaveBeenCalled()
  })
  it('does not observe or dispose preparation while its original Promise is still running',async()=>{
    const f=fixture();let fail!:(error:Error)=>void
    f.prepared.materialize.mockImplementationOnce(()=>new Promise((_resolve,reject)=>{fail=reject}))
    const creating=f.create().catch(error=>error)
    await vi.waitFor(()=>expect(f.prepared.materialize).toHaveBeenCalledOnce())
    try {
      expect(await f.backend.observe(f.record)).toMatchObject({state:'unknown',creation_settled:false})
      expect(await f.backend.stop(f.record)).toMatchObject({state:'unknown',creation_settled:false})
      expect(f.resources.inspectPreparation).not.toHaveBeenCalled();expect(f.resources.disposePreparation).not.toHaveBeenCalled()
    }finally{fail(new Error('preparation finished'));await creating}
  })
  it('recovers fully prepared resources for precise cleanup without recreating preparation or a POST',async()=>{
    const f=fixture();f.persist('prepared')
    expect(await f.backend.stop(f.record)).toMatchObject({state:'stopped',creation_settled:true})
    expect(f.resources.disposePreparation).toHaveBeenCalledWith(f.record,f.plan,undefined)
    expect(f.resources.prepare).not.toHaveBeenCalled();expect(f.platform.createSandbox).not.toHaveBeenCalled();expect(f.platform.deleteSandbox).not.toHaveBeenCalled()
  })
  it('keeps recovered preparing unsettled without proof that the original creator finished',async()=>{
    const f=fixture();f.persist('preparing')
    expect(await f.backend.stop(f.record)).toMatchObject({state:'unknown',creation_settled:false,resources_reclaimed:false})
    expect(f.resources.inspectPreparation).not.toHaveBeenCalled();expect(f.resources.disposePreparation).not.toHaveBeenCalled()
  })
  it('does not dispatch when the prepared or dispatching journal transition fails',async()=>{
    for(const phase of ['prepared','dispatching']) {
      const f=fixture(),write=PrivateExecutionJournal.prototype.write
      const mocked=vi.spyOn(PrivateExecutionJournal.prototype,'write').mockImplementation(function(this:PrivateExecutionJournal<unknown>,value:any){
        if(value.phase===phase)throw new Error('journal failure')
        return write.call(this,value)
      })
      try {
        await expect(f.create()).rejects.toThrow('journal failure')
        expect(f.platform.createSandbox).not.toHaveBeenCalled()
      }finally{mocked.mockRestore()}
    }
  })
  it('does not mutate OS resources if initial preparation journaling fails',async()=>{
    const f=fixture(),initialize=PrivateExecutionJournal.initialize
    vi.spyOn(PrivateExecutionJournal,'initialize').mockImplementation((directory,file,value)=>{
      if(file.startsWith('creation-'))throw new Error('journal init failure')
      return initialize(directory,file,value)
    })
    await expect(f.create()).rejects.toThrow('journal init failure')
    expect(f.prepared.materialize).not.toHaveBeenCalled();expect(f.platform.createSandbox).not.toHaveBeenCalled()
  })
  it.each(['owner','digest','phase','contradiction'])('refuses inconsistent %s preparation metadata before cleanup',async change=>{
    const f=fixture();f.persist('prepared')
    const file=path.join(f.directory,'creation-'+f.record.domain_id+'.json'),value=JSON.parse(fs.readFileSync(file,'utf8'))
    if(change==='owner')value.owner.instance_id='b'
    if(change==='digest')value.plan_sha256='0'.repeat(64)
    if(change==='phase')value.phase='completed'
    if(change==='contradiction')f.record.sandbox_id=f.sandbox
    fs.writeFileSync(file,JSON.stringify(value)+'\n')
    await expect(f.backend.stop(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.resources.disposePreparation).not.toHaveBeenCalled();expect(f.platform.deleteSandbox).not.toHaveBeenCalled()
  })
  it('persists possible dispatch before the only backend POST',async()=>{
    const f=fixture()
    f.platform.createSandbox.mockImplementationOnce(async()=>{
      const stage=JSON.parse(fs.readFileSync(path.join(f.directory,'creation-'+f.record.domain_id+'.json'),'utf8'))
      expect(stage).toMatchObject({phase:'dispatching',domain_id:f.record.domain_id,owner:f.record.owner})
      return f.sandbox
    })
    await expect(f.create()).resolves.toBe(f.sandbox)
  })
  it('persists the protected plan before its single POST and records the ID before opening a pipe',async()=>{
    const f=fixture()
    f.platform.createSandbox.mockImplementationOnce(async request=>{
      expect(JSON.parse(fs.readFileSync(path.join(f.directory,'domain-'+f.record.domain_id+'.json'),'utf8'))).toMatchObject({commitment_id:'commit',workload_uid:62001})
      expect(request).toEqual({...JSON.parse(f.plan.request_json),metadata:{'crabot.domain_id':f.record.domain_id}})
      expect(f.remember).not.toHaveBeenCalled();return f.sandbox
    })
    f.connect.mockImplementationOnce(async()=>{expect(f.remember).toHaveBeenCalledWith(f.sandbox);return f.bridge as unknown as ExecutionBridgeClient})
    expect(await f.create()).toBe(f.sandbox)
    expect(f.platform.createSandbox).toHaveBeenCalledTimes(1)
    expect(f.connect.mock.calls[0][4]).toBe('owner')
    expect(await f.backend.observe(f.record)).toMatchObject({creation_settled:true})
  })
  it('never sends a POST after runtime revocation during resource preparation',async()=>{
    const f=fixture();f.expire()
    await expect(f.create()).rejects.toThrow('STALE_INSTANCE')
    expect(f.platform.createSandbox).not.toHaveBeenCalled();expect(f.connect).not.toHaveBeenCalled()
  })
  it.each(['owner','resources','uid','root'] as const)('rejects a changed %s before backend creation',async change=>{
    const f=fixture()
    if(change==='owner')f.plan.owner={instance_id:'b',runtime_id:'one'}
    if(change==='resources')f.plan.roles.work.memory_bytes++
    if(change==='uid')f.plan.workload_uid=62002
    if(change==='root')f.plan.workload_uid=0
    await expect(f.create()).rejects.toThrow()
    expect(f.platform.createSandbox).not.toHaveBeenCalled();expect(f.connect).not.toHaveBeenCalled()
  })
  it('keeps a lost create response unsettled despite empty engine inventory or a stop attempt',async()=>{
    const f=fixture();f.platform.createSandbox.mockRejectedValueOnce(new Error('lost response'))
    await expect(f.create()).rejects.toThrow('lost response')
    vi.mocked(f.resources.inspect).mockImplementationOnce(async actual=>({...f.proof(actual),state:'stopped',creation_settled:true}))
    expect(await f.backend.stop(f.record)).toMatchObject({state:'stopped',creation_settled:false})
    expect(f.platform.createSandbox).toHaveBeenCalledTimes(1);expect(f.platform.deleteSandbox).not.toHaveBeenCalled();expect(f.resources.dispose).not.toHaveBeenCalled()
  })
  it('retains a known ID after a bridge failure, permitting exact cleanup without another POST',async()=>{
    const f=fixture();f.connect.mockRejectedValueOnce(new Error('bridge failed'))
    await expect(f.create()).rejects.toThrow('bridge failed')
    expect(f.record.sandbox_id).toBe(f.sandbox)
    vi.mocked(f.resources.inspect).mockImplementation(async actual=>({...f.proof(actual),state:'stopped'}))
    expect(await f.backend.stop(f.record)).toMatchObject({state:'stopped',creation_settled:true})
    expect(f.platform.deleteSandbox).toHaveBeenCalledWith(f.sandbox);expect(f.resources.dispose).toHaveBeenCalledTimes(1)
    expect(f.platform.createSandbox).toHaveBeenCalledTimes(1)
  })
  it('does not mistake successful DELETE or a missing API object for an empty native domain',async()=>{
    const f=fixture();await f.create()
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
    expect(await f.backend.stop(f.record)).toMatchObject({state:'running'})
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stage=observe_exit code=OUTCOME_UNKNOWN'))
    expect(f.resources.dispose).not.toHaveBeenCalled();expect(f.bridge.close).not.toHaveBeenCalled()
  })
  it('reports the failed delete stage without passing through the original error text',async()=>{
    const f=fixture();await f.create()
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
    const failure=new Error('ECONNREFUSED private-backend-response')
    f.platform.deleteSandbox.mockRejectedValueOnce(failure)
    await expect(f.backend.stop(f.record)).rejects.toBe(failure)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0][0]).toContain('stage=delete_sandbox code=OUTCOME_UNKNOWN')
    expect(warn.mock.calls[0][0]).not.toContain(failure.message)
    expect(warn.mock.calls[0][0]).not.toContain('管理连接被拒绝')
    expect(f.resources.reclaim).not.toHaveBeenCalled()
  })
  it('explains a known refused management connection while retaining the original unknown stop',async()=>{
    const f=fixture();await f.create()
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
    const failure=Object.defineProperty(new ExecutionControlError('OUTCOME_UNKNOWN'),'cause',{value:'ECONNREFUSED'})
    f.platform.deleteSandbox.mockRejectedValueOnce(failure)
    await expect(f.backend.stop(f.record)).rejects.toBe(failure)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0][0]).toContain('stage=delete_sandbox code=OUTCOME_UNKNOWN')
    expect(warn.mock.calls[0][0]).toContain('管理连接被拒绝（ECONNREFUSED）')
    expect(warn.mock.calls[0][0]).toContain('服务可能仍在准备')
    expect(warn.mock.calls[0][0]).toContain('显式重试原实例的停止')
    expect(f.platform.deleteSandbox).toHaveBeenCalledTimes(1)
    expect(f.resources.dispose).not.toHaveBeenCalled();expect(f.resources.reclaim).not.toHaveBeenCalled()
  })
  it('waits for a pending observer before disposing its late connection and temporary mounts',async()=>{
    const f=fixture();f.record.sandbox_id=f.sandbox;f.persist()
    let finish!:(value:ExecutionBridgeClient)=>void
    f.connect.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const reading=f.backend.read(f.context,f.record,0,128)
    await vi.waitFor(()=>expect(f.connect).toHaveBeenCalledOnce())
    vi.mocked(f.resources.inspect).mockImplementation(async actual=>({...f.proof(actual),state:'stopped'}))
    const stopping=f.backend.stop(f.record)
    await vi.waitFor(()=>expect(f.resources.inspect).toHaveBeenCalledTimes(2))
    expect(f.resources.dispose).not.toHaveBeenCalled()
    finish(f.bridge as unknown as ExecutionBridgeClient)
    const results=await Promise.allSettled([reading,stopping])
    expect(results[1]).toMatchObject({status:'fulfilled',value:{state:'stopped'}})
    expect(f.bridge.close).toHaveBeenCalledOnce();expect(f.resources.dispose).toHaveBeenCalledOnce()
  })
  it('attaches only as observer after service recovery and never manufactures a new input pipe',async()=>{
    const f=fixture();f.record.sandbox_id=f.sandbox;f.persist()
    const outputs=await Promise.all([f.backend.read(f.context,f.record,0,128),f.backend.read(f.context,f.record,0,128)])
    expect(outputs[0]).toMatchObject({exit_code:null});expect(f.connect).toHaveBeenCalledTimes(1)
    expect(f.connect.mock.calls[0][4]).toBe('observe')
    expect(f.platform.createSandbox).not.toHaveBeenCalled()
  })
  it('rejects foreign observation facts before opening the domain stream',async()=>{
    const f=fixture();vi.mocked(f.resources.inspect).mockImplementationOnce(async actual=>({...f.proof(actual),owner:{instance_id:'b',runtime_id:'one'}}))
    await expect(f.create()).rejects.toThrow('NOT_READY');expect(f.connect).not.toHaveBeenCalled()
  })
  it('disposes a late local bridge after backend closure without claiming payload exit or releasing resources',async()=>{
    const f=fixture();f.connect.mockImplementationOnce(async()=>{f.backend.close();return f.bridge as unknown as ExecutionBridgeClient})
    await expect(f.create()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.bridge.close).toHaveBeenCalledOnce();expect(f.unknown).toHaveBeenCalled()
    expect(f.resources.dispose).not.toHaveBeenCalled();expect(f.platform.deleteSandbox).not.toHaveBeenCalled()
    await expect(f.backend.prepare(f.context,f.request)).rejects.toThrow('SERVICE_UNAVAILABLE')
  })
  it('does not open a pipe after a late create response for a stopped or revoked runtime',async()=>{
    const f=fixture();f.platform.createSandbox.mockImplementationOnce(async()=>{f.expire();return f.sandbox})
    expect(await f.create()).toBe(f.sandbox);expect(f.remember).toHaveBeenCalledWith(f.sandbox)
    expect(f.connect).not.toHaveBeenCalled()
  })
  it('rejects cross-instance output and old-runtime input before transport side effects',async()=>{
    const f=fixture();await f.create()
    await expect(f.backend.read({...f.context,owner:{instance_id:'b',runtime_id:'one'}},f.record,0,128)).rejects.toThrow('STALE_INSTANCE')
    await expect(f.backend.write({...f.context,owner:{instance_id:'a',runtime_id:'two'}},f.record,Buffer.from('x'))).rejects.toThrow('STALE_INSTANCE')
    expect(f.bridge.read).not.toHaveBeenCalled();expect(f.bridge.write).not.toHaveBeenCalled()
  })
})
