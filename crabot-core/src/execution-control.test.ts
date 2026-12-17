import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { ExecutionControlAuthority } from './execution-control-authority.js'
import { ExecutionControlDispatch, type ExecutionControlContext, type ExecutionControlOperations } from './execution-control-dispatch.js'
import { controlBase64, ExecutionControlError, parseExecutionControlRequest } from './execution-control-protocol.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionControlRequest } from './execution-control-types.js'

const generation='aeeb87be-cab1-45c1-a0d0-55da19ba751e'
const base={version:1 as const,id:1,generation}
const peer={pid:123,parent:12,started:'start-1',owner:'62001',executable:'/opt/crabot/node'}
const account={uid:62001,data_dir:'/home/a/.crabot/data-100',enabled:true}
function authorityFixture() {
  const native={inspectProcess:vi.fn(()=>({...peer})),inspectProcessArguments:vi.fn(()=>[peer.executable,'/opt/crabot/core.js'])}
  let accounts=[{...account}]
  const managed=vi.fn(()=>true)
  const authority=new ExecutionControlAuthority(native,()=>accounts,peer.executable,'/opt/crabot/core.js','boot-1',managed)
  return {authority,native,managed,setAccounts:(next:typeof accounts)=>{accounts=next}}
}
function dispatchFixture() {
  const actor=authorityFixture().authority.authorize(peer)
  let current=true
  const context:ExecutionControlContext={...actor,connection_id:'connection-a',isCurrent:()=>current}
  let record:ExecutionDomainRecord={domain_id:'domain-a',execution_id:'work',owner:actor.owner,commitment_id:'commit-a',sandbox_id:'private-sandbox',state:'ready',stop_requested:false}
  const operations:ExecutionControlOperations={
    status:vi.fn(async()=>({state:'not_ready' as const,reason_codes:['BACKEND_UNAVAILABLE' as const]})),
    assertWorkAllowed:vi.fn(async()=>{}),create:vi.fn(async()=>record),findDomain:vi.fn(async()=>record),findExecution:vi.fn(async()=>record),
    stop:vi.fn(async()=>({...record,state:'stopped' as const,stop_requested:true})),write:vi.fn(async()=>{}),
    read:vi.fn(async()=>({chunks:[{offset:0,stream:'stdout' as const,data_base64:Buffer.from('你好').toString('base64')}],next_offset:6,eof:false,exit_code:null})),
    unknown:vi.fn(),disconnected:vi.fn(),
  }
  const dispatch=new ExecutionControlDispatch(operations)
  const create:ExecutionControlRequest={...base,method:'create_domain',execution_id:'work',profile_id:'mcp',workspace_id:'default'}
  const write:ExecutionControlRequest={...base,method:'write_input',domain_id:record.domain_id,input_sequence:1,data_base64:'eA=='}
  return {context,operations,dispatch,create,write,record,setRecord:(next:ExecutionDomainRecord)=>{record=next},expire:()=>{current=false}}
}

describe('restricted execution protocol',()=>{
  const turn = { action: 'request' as const, turn_id: generation }
  const envelope = { ...base, method: 'system_execution_turn' as const, turn }

  it('accepts only the private turn identifier and action, without business or account data', () => {
    expect(parseExecutionControlRequest(envelope)).toEqual(envelope)
    for (const extra of [{ uid: 62002 }, { text: 'private' }, { owner: 'other' }, { target_session: 'other' }]) {
      expect(() => parseExecutionControlRequest({ ...envelope, ...extra })).toThrow('INVALID_REQUEST')
      expect(() => parseExecutionControlRequest({ ...envelope, turn: { ...turn, ...extra } })).toThrow('INVALID_REQUEST')
    }
  })

  it('uses only the verified peer for a short turn and never reserves, starts or stops a domain', async () => {
    const f = dispatchFixture()
    const result = { state: 'ready' as const, turn_id: generation, valid_for_ms: 500 }
    const take = vi.fn(() => result)
    const dispatch = new ExecutionControlDispatch(f.operations, undefined, undefined, undefined, take)
    await expect(f.dispatch.call(f.context, envelope)).rejects.toThrow('UNAUTHORIZED')
    await expect(dispatch.call(f.context, envelope)).resolves.toEqual({ owner: f.context.owner, turn: result })
    expect(take).toHaveBeenCalledWith(f.context.owner, turn)
    expect(f.operations.assertWorkAllowed).toHaveBeenCalledTimes(1)
    expect(f.operations.create).not.toHaveBeenCalled()
    expect(f.operations.stop).not.toHaveBeenCalled()
    result.turn_id = 'wrong'
    await expect(dispatch.call(f.context, envelope)).rejects.toThrow('SERVICE_UNAVAILABLE')
  })

  it('blocks an unprotected or replaced runtime while keeping withdrawal independent of work permission', async () => {
    const f = dispatchFixture()
    const done = { state: 'finished' as const, turn_id: generation }
    const take = vi.fn(() => done)
    const dispatch = new ExecutionControlDispatch(f.operations, undefined, undefined, undefined, take)
    vi.mocked(f.operations.assertWorkAllowed).mockRejectedValueOnce(new ExecutionControlError('NOT_READY'))
    await expect(dispatch.call(f.context, envelope)).rejects.toThrow('NOT_READY')
    expect(take).not.toHaveBeenCalled()
    await expect(dispatch.call(f.context, { ...envelope, turn: { ...turn, action: 'finish' } })).resolves.toEqual({
      owner: f.context.owner, turn: done,
    })
    expect(f.operations.assertWorkAllowed).toHaveBeenCalledTimes(1)
    vi.mocked(f.operations.assertWorkAllowed).mockImplementationOnce(async () => f.expire())
    await expect(dispatch.call(f.context, envelope)).rejects.toThrow('STALE_INSTANCE')
    expect(take).toHaveBeenCalledTimes(1)
  })

  it('reads only the original personal setting without work admission or a client-supplied identity', async () => {
    const f = dispatchFixture(), request = { ...base, method: 'read_user_sandbox_setting' as const }
    expect(parseExecutionControlRequest(request)).toEqual(request)
    for (const extra of [{ uid: 62001 }, { data_dir: account.data_dir }, { desired_policy: 'disabled' }, { bearer: 'secret' }]) {
      expect(() => parseExecutionControlRequest({ ...request, ...extra })).toThrow('INVALID_REQUEST')
    }
    await expect(f.dispatch.call(f.context, request)).rejects.toThrow('UNAUTHORIZED')
    const setting = { installation_id: generation, owner: String(f.context.uid),
      desired_policy: 'disabled' as const, running_policy: 'enabled' as const, settings_revision: 1 }
    const read = vi.fn(() => setting)
    const dispatch = new ExecutionControlDispatch(f.operations, read)
    await expect(dispatch.call(f.context, request)).resolves.toEqual({ runtime: f.context.owner, setting })
    expect(read).toHaveBeenCalledWith(f.context)
    expect(f.operations.status).not.toHaveBeenCalled()
    expect(f.operations.assertWorkAllowed).not.toHaveBeenCalled()
    read.mockReturnValueOnce({ ...setting, owner: '62002' })
    await expect(dispatch.call(f.context, request)).rejects.toThrow()
    read.mockImplementationOnce(() => { f.expire(); return setting })
    await expect(dispatch.call(f.context, request)).rejects.toThrow('STALE_INSTANCE')
    expect(f.operations.create).not.toHaveBeenCalled()
  })

  it('accepts only the documented methods and references',()=>{
    for(const input of [
      {method:'get_status'},{method:'create_domain',execution_id:'e',profile_id:'browser',workspace_id:'default'},
      {method:'get_domain',domain_id:'d'},{method:'stop_domain',domain_id:'d'},{method:'retire_domain',domain_id:'d'}, {method:'inspect_execution',execution_id:'e'},
      {method:'write_input',domain_id:'d',input_sequence:1,data_base64:'eA=='},{method:'read_output',domain_id:'d',offset:0,max_bytes:32768},
    ])expect(parseExecutionControlRequest({...base,...input})).toEqual({...base,...input})
  })
  it.each([
    {method:'get_status',owner:'62002'}, {method:'get_status',command:'sudo'}, {method:'get_status',id:0},
    {method:'get_status',generation:'old'}, {method:'create_domain',execution_id:'e',profile_id:'/root',workspace_id:'default'},
    {method:'create_domain',execution_id:'e',profile_id:'ok',workspace_id:'/home/b'},
    {method:'write_input',domain_id:'d',input_sequence:1,data_base64:'eA'},
    {method:'write_input',domain_id:'d',input_sequence:1,data_base64:'eB=='},
    {method:'read_output',domain_id:'d',offset:Number.MAX_SAFE_INTEGER+1,max_bytes:1},
    {method:'read_output',domain_id:'d',offset:0,max_bytes:32769},
    {method:'retire_domain',domain_id:'d',owner:'62002'},
    {method:'retire_domain',domain_id:'../other'},
    {method:'retire_domain',domain_id:'d',stopped:true},
  ])('rejects forged or unbounded fields without echoing data %#',input=>{
    expect(()=>parseExecutionControlRequest({...base,...input})).toThrow('INVALID_REQUEST')
  })
  it('binds workspace Git to a dedicated execution ID and an original task without a Provider', () => {
    const request = { ...base, method: 'create_domain', profile_id: 'workspace-git-v1', workspace_id: 'default',
      execution_id: 'workspace-git-' + generation,
      task_workspace: { layout: 'default_task', worker_id: 'w-' + generation, device: '8', inode: '15' } }
    expect(parseExecutionControlRequest(request)).toEqual(request)
    for (const change of [
      { profile_id: 'builtin-file-v1' }, { execution_id: 'builtin-file-' + generation }, { execution_id: 'workspace-git-other' },
      { workspace_id: generation }, { task_workspace: undefined }, { worker_runtime: { device: '8', inode: '16' } },
      { provider_hostname: 'api.example.com' },
    ]) expect(() => parseExecutionControlRequest({ ...request, ...change })).toThrow('INVALID_REQUEST')
  })
  it('binds Codex execution IDs and private paths before admitting an authorized Provider', () => {
    const worker = 'w-' + generation
    const request = { ...base, method: 'create_domain', profile_id: 'worker-codex-v1', workspace_id: 'default',
      execution_id: 'worker-codex-' + worker + '-' + generation,
      task_workspace: { layout: 'default_task', worker_id: worker, device: '8', inode: '15' },
      worker_runtime: { device: '8', inode: '16' }, provider_hostname: 'api.example.com',
    }
    expect(parseExecutionControlRequest(request)).toEqual(request)
    expect(() => parseExecutionControlRequest({ ...request, execution_id: 'worker-codex-other-actor-' + generation })).toThrow('INVALID_REQUEST')
    expect(() => parseExecutionControlRequest({ ...request, provider_hostname: '127.0.0.1' })).toThrow('INVALID_REQUEST')
    const { provider_hostname: _provider, ...offline } = request
    expect(() => parseExecutionControlRequest(offline)).toThrow('INVALID_REQUEST')
    expect(() => parseExecutionControlRequest({ ...request, profile_id: 'worker-terminal-v1' })).toThrow('INVALID_REQUEST')
  })
  it('limits decoded input before dispatch and preserves binary bytes',()=>{
    const bytes=Buffer.alloc(32768,255)
    expect(controlBase64(bytes.toString('base64'))).toEqual(bytes)
    expect(()=>controlBase64(Buffer.alloc(32769).toString('base64'))).toThrow('INVALID_REQUEST')
  })
  it.each(['builtin-shell-v1', 'builtin-file-v1'])('requires the original task directory identity on %s', profile_id => {
    const original = { layout: 'default_task', worker_id: 'w-' + generation, device: '0', inode: '18446744073709551615' }
    const create = { ...base, method: 'create_domain', execution_id: 'task-tool', profile_id, workspace_id: 'default' }
    expect(parseExecutionControlRequest({ ...create, task_workspace: original })).toEqual({ ...create, task_workspace: original })
    expect(() => parseExecutionControlRequest(create)).toThrow('INVALID_REQUEST')
    expect(() => parseExecutionControlRequest({ ...create, profile_id: 'mcp-stdio-v1', task_workspace: original })).toThrow('INVALID_REQUEST')
    expect(() => parseExecutionControlRequest({ ...create, workspace_id: generation, task_workspace: original })).toThrow('INVALID_REQUEST')
    for (const overrides of [
      { worker_id: 'w-../private' }, { worker_id: 'default' }, { layout: 'project' }, { inode: '0' },
      { inode: '01' }, { inode: '18446744073709551616' }, { device: 0 }, { source: '/tmp/project' },
    ]) {
      expect(() => parseExecutionControlRequest({ ...create, task_workspace: { ...original, ...overrides } })).toThrow('INVALID_REQUEST')
    }
  })
})

describe('consumed-domain metadata confirmation',()=>{
  const request = () => parseExecutionControlRequest({...base,method:'retire_domain',domain_id:'domain-a'})
  const stopped = (f:ReturnType<typeof dispatchFixture>):ExecutionDomainRecord => ({...f.record,state:'stopped',stop_requested:true})

  it('requires the independently qualified retirement implementation',async()=>{
    const f=dispatchFixture();f.setRecord(stopped(f))
    await expect(f.dispatch.call(f.context,request())).rejects.toThrow('NOT_READY')
    expect(f.operations.stop).not.toHaveBeenCalled()
  })
  it('consumes only the current stopped domain and returns no business proof',async()=>{
    const f=dispatchFixture(),retire=vi.fn(async()=>{});f.setRecord(stopped(f))
    Object.assign(f.operations,{retire})
    await expect(f.dispatch.call(f.context,request())).resolves.toBeNull()
    expect(retire).toHaveBeenCalledWith(f.context,'domain-a')
    expect(f.operations.assertWorkAllowed).not.toHaveBeenCalled()
    expect(f.operations.stop).not.toHaveBeenCalled()
  })
  it.each(['foreign','prior','active'])('rejects %s records before metadata effects',async mode=>{
    const f=dispatchFixture(),retire=vi.fn(async()=>{}),record=stopped(f)
    if(mode==='foreign')record.owner={...record.owner,instance_id:'other-instance'}
    if(mode==='prior')record.owner={...record.owner,runtime_id:'old-runtime'}
    if(mode==='active')record.state='ready'
    f.setRecord(record);Object.assign(f.operations,{retire})
    await expect(f.dispatch.call(f.context,request())).rejects.toThrow(mode==='active'?'NOT_READY':'UNAUTHORIZED')
    expect(retire).not.toHaveBeenCalled();expect(f.operations.stop).not.toHaveBeenCalled()
  })
  it('lets the trusted retirement owner resume an original intent after its SQL row was deleted',async()=>{
    const f=dispatchFixture(),retire=vi.fn(async()=>{})
    vi.mocked(f.operations.findDomain).mockResolvedValueOnce(null);Object.assign(f.operations,{retire})
    await expect(f.dispatch.call(f.context,request())).resolves.toBeNull()
    expect(retire).toHaveBeenCalledWith(f.context,'domain-a')
  })
  it('does not turn an unknown handle into a successful acknowledgement',async()=>{
    const f=dispatchFixture(),retire=vi.fn(async()=>{throw new ExecutionControlError('UNAUTHORIZED')})
    vi.mocked(f.operations.findDomain).mockResolvedValueOnce(null);Object.assign(f.operations,{retire})
    await expect(f.dispatch.call(f.context,request())).rejects.toThrow('UNAUTHORIZED')
    expect(f.operations.create).not.toHaveBeenCalled();expect(f.operations.stop).not.toHaveBeenCalled()
  })
  it('rechecks the original peer after lookup before metadata effects',async()=>{
    const f=dispatchFixture(),retire=vi.fn(async()=>{})
    vi.mocked(f.operations.findDomain).mockImplementationOnce(async()=>{f.expire();return stopped(f)})
    Object.assign(f.operations,{retire})
    await expect(f.dispatch.call(f.context,request())).rejects.toThrow('STALE_INSTANCE')
    expect(retire).not.toHaveBeenCalled()
  })
  it('preserves a confirmed stop when metadata confirmation fails',async()=>{
    const f=dispatchFixture(),retire=vi.fn(async()=>{throw new ExecutionControlError('NOT_READY')})
    f.setRecord(stopped(f));Object.assign(f.operations,{retire})
    await expect(f.dispatch.call(f.context,request())).rejects.toThrow('NOT_READY')
    expect(f.operations.stop).not.toHaveBeenCalled()
    await expect(f.dispatch.call(f.context,{...base,method:'get_domain',domain_id:'domain-a'})).resolves.toMatchObject({state:'stopped'})
  })
  it('does not acknowledge metadata completion to an expired original peer',async()=>{
    const f=dispatchFixture(),retire=vi.fn(async()=>{f.expire()});f.setRecord(stopped(f))
    Object.assign(f.operations,{retire})
    await expect(f.dispatch.call(f.context,request())).rejects.toThrow('STALE_INSTANCE')
    expect(retire).toHaveBeenCalledTimes(1);expect(f.operations.stop).not.toHaveBeenCalled()
  })
})

describe('kernel process and registered instance authority',()=>{
  it('derives owner from native identity and root inventory, not business generation',()=>{
    const {authority}=authorityFixture(),actor=authority.authorize(peer)
    expect(actor.owner.instance_id).toBe(createHash('sha256').update('62001\0'+account.data_dir).digest('hex'))
    expect(actor.owner.runtime_id).toBe(createHash('sha256').update('boot-1\0'+'62001\0'+'123\0start-1').digest('hex'))
    expect(Object.isFrozen(actor.owner)).toBe(true)
  })
  it('rejects matching Core argv without a current managed birth and rechecks a revoked birth',()=>{
    const {authority,managed}=authorityFixture(),actor=authority.authorize(peer)
    expect(managed).toHaveBeenCalledWith(peer,actor.owner.instance_id)
    managed.mockReturnValue(false)
    expect(()=>authority.authorize(peer)).toThrow('UNAUTHORIZED')
    expect(()=>authority.revalidate(actor)).toThrow('UNAUTHORIZED')
    managed.mockImplementation(()=>{throw new Error('private launch details')})
    expect(()=>authority.authorize(peer)).toThrow('UNAUTHORIZED')
  })
  it('does not accept an asynchronous verifier as positive managed birth evidence',()=>{
    const {authority,managed}=authorityFixture()
    managed.mockReturnValue(Promise.resolve(false) as unknown as boolean)
    expect(()=>authority.authorize(peer)).toThrow('UNAUTHORIZED')
  })
  it('requires a managed verifier and rejects parent replacement during managed verification',()=>{
    const {authority,native,managed}=authorityFixture()
    expect(()=>new ExecutionControlAuthority(native,()=>[account],peer.executable,'/opt/crabot/core.js','boot-1',undefined as never)).toThrow()
    managed.mockImplementation(()=>{native.inspectProcess.mockReturnValue({...peer,parent:99});return true})
    expect(()=>authority.authorize(peer)).toThrow('UNAUTHORIZED')
  })
  it('rejects another entrypoint, Node flags, root, PID replacement and native failure',()=>{
    for(const args of [[peer.executable,'/tmp/fake.js'],[peer.executable,'--require','/tmp/preload','/opt/crabot/core.js']]) {
      const {authority,native}=authorityFixture(); native.inspectProcessArguments.mockReturnValue(args)
      expect(()=>authority.authorize(peer)).toThrow('UNAUTHORIZED')
    }
    const {authority,native}=authorityFixture()
    expect(()=>authority.authorize({...peer,owner:'0'})).toThrow('UNAUTHORIZED')
    native.inspectProcess.mockReturnValue({...peer,started:'replacement'})
    expect(()=>authority.authorize(peer)).toThrow('UNAUTHORIZED')
    native.inspectProcess.mockImplementation(()=>{throw new Error('raw secret')})
    expect(()=>authority.authorize(peer)).toThrow('UNAUTHORIZED')
  })
  it('checks identity again after argv inspection',()=>{
    const {authority,native}=authorityFixture()
    native.inspectProcess.mockReturnValueOnce(peer).mockReturnValueOnce({...peer,started:'other'})
    expect(()=>authority.authorize(peer)).toThrow('UNAUTHORIZED')
  })
  it('rejects disabled/duplicate bindings and invalidates a changed binding',()=>{
    const {authority,setAccounts}=authorityFixture(),actor=authority.authorize(peer)
    setAccounts([{...account,data_dir:'/home/a/other'}])
    expect(()=>authority.revalidate(actor)).toThrow('STALE_INSTANCE')
    for(const accounts of [[],[{...account,enabled:false}],[account,account],[{...account,data_dir:'/home/a/../b'}]]) {
      setAccounts(accounts);expect(()=>authority.authorize(peer)).toThrow('UNAUTHORIZED')
    }
  })
})

describe('owned domain dispatch',()=>{
  it('never reports ready when infrastructure is unqualified and never leaks backend fields',async()=>{
    const f=dispatchFixture()
    expect(await f.dispatch.call(f.context,{...base,method:'get_status'})).toEqual({owner:f.context.owner,state:'not_ready',reason_codes:['BACKEND_UNAVAILABLE']})
    const result=await f.dispatch.call(f.context,f.create)
    expect(result).toEqual({domain_id:'domain-a',execution_id:'work',state:'ready',stop_requested:false,prior_runtime:false})
    expect(JSON.stringify(result)).not.toContain('private-sandbox')
  })
  it('denies every cross-instance observation, stop and input before backend side effects',async()=>{
    const f=dispatchFixture();f.setRecord({...f.record,owner:{...f.record.owner,instance_id:'other'}})
    for(const request of [
      {...base,method:'get_domain',domain_id:'domain-a'}, {...base,method:'stop_domain',domain_id:'domain-a'},
      {...base,method:'read_output',domain_id:'domain-a',offset:0,max_bytes:16},f.write,
    ])await expect(f.dispatch.call(f.context,request as ExecutionControlRequest)).rejects.toThrow('UNAUTHORIZED')
    expect(f.operations.stop).not.toHaveBeenCalled();expect(f.operations.write).not.toHaveBeenCalled();expect(f.operations.read).not.toHaveBeenCalled()
  })
  it('allows observing/stopping own prior runtime but never revives its input',async()=>{
    const f=dispatchFixture();f.setRecord({...f.record,owner:{...f.record.owner,runtime_id:'prior'}})
    await expect(f.dispatch.call(f.context,{...base,method:'get_domain',domain_id:'domain-a'})).resolves.toMatchObject({prior_runtime:true})
    await expect(f.dispatch.call(f.context,f.write)).rejects.toThrow('NOT_READY')
    await expect(f.dispatch.call(f.context,{...base,method:'inspect_execution',execution_id:'work'})).rejects.toThrow('SERVICE_UNAVAILABLE')
    await expect(f.dispatch.call(f.context,{...base,method:'stop_domain',domain_id:'domain-a'})).resolves.toMatchObject({state:'stopped',prior_runtime:true})
  })
  it('does not dispatch work if readiness gate fails or the actor changes during a wait',async()=>{
    const f=dispatchFixture()
    vi.mocked(f.operations.assertWorkAllowed).mockRejectedValueOnce(new ExecutionControlError('NOT_READY'))
    await expect(f.dispatch.call(f.context,f.create)).rejects.toThrow('NOT_READY')
    vi.mocked(f.operations.assertWorkAllowed).mockImplementationOnce(async()=>{f.expire()})
    await expect(f.dispatch.call(f.context,f.create)).rejects.toThrow('STALE_INSTANCE')
    expect(f.operations.create).not.toHaveBeenCalled()
  })
  it('binds writes to the original channel and never reuses a sequence after failure',async()=>{
    const f=dispatchFixture();await f.dispatch.call(f.context,f.create)
    await expect(f.dispatch.call({...f.context,connection_id:'other'},f.write)).rejects.toThrow('OUTCOME_UNKNOWN')
    vi.mocked(f.operations.write).mockRejectedValueOnce(new Error('backend raw error'))
    await expect(f.dispatch.call(f.context,f.write)).rejects.toThrow('backend raw error')
    await expect(f.dispatch.call(f.context,f.write)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.operations.write).toHaveBeenCalledTimes(1)
    f.dispatch.disconnected(f.context)
    expect(f.operations.disconnected).toHaveBeenCalledWith(f.context,['domain-a'])
    await expect(f.dispatch.call(f.context,{...f.write,input_sequence:2} as ExecutionControlRequest)).rejects.toThrow('OUTCOME_UNKNOWN')
  })
  it('does not reset input sequencing by returning an already connected domain from create',async()=>{
    const f=dispatchFixture();await f.dispatch.call(f.context,f.create)
    await f.dispatch.call(f.context,f.write)
    await expect(f.dispatch.call(f.context,f.create)).rejects.toThrow('OUTCOME_UNKNOWN')
    await expect(f.dispatch.call(f.context,f.write)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.operations.write).toHaveBeenCalledTimes(1)
  })
  it('does not interleave simultaneous writes into one input stream',async()=>{
    const f=dispatchFixture();await f.dispatch.call(f.context,f.create)
    let finish!:()=>void
    vi.mocked(f.operations.write).mockImplementationOnce(()=>new Promise<void>(resolve=>{finish=resolve}))
    const first=f.dispatch.call(f.context,f.write)
    await vi.waitFor(()=>expect(f.operations.write).toHaveBeenCalledTimes(1))
    await expect(f.dispatch.call(f.context,{...f.write,input_sequence:2} as ExecutionControlRequest)).rejects.toThrow('OUTCOME_UNKNOWN')
    finish();await first
  })
  it('checks output offsets and byte budget and does not confuse EOF with stopped',async()=>{
    const f=dispatchFixture(),read={...base,method:'read_output' as const,domain_id:'domain-a',offset:0,max_bytes:6}
    await expect(f.dispatch.call(f.context,read)).resolves.toMatchObject({next_offset:6,eof:false,exit_code:null})
    await expect(f.dispatch.call(f.context,{...read,max_bytes:5})).rejects.toThrow('SERVICE_UNAVAILABLE')
    vi.mocked(f.operations.read).mockResolvedValueOnce({chunks:[],next_offset:1,eof:true,exit_code:0})
    await expect(f.dispatch.call(f.context,read)).rejects.toThrow('SERVICE_UNAVAILABLE')
  })
})
