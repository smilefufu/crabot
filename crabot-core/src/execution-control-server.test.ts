import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionControlAuthority } from './execution-control-authority.js'
import { ExecutionControlDispatch, type ExecutionControlOperations } from './execution-control-dispatch.js'
import { ExecutionControlServer, type ExecutionControlLimits } from './execution-control-server.js'
import { ExecutionControlWire } from './execution-control-wire.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'
import { managedDesktopControlPollMs } from './execution-agent-mcp-factory.js'
import type { connectExecutionControl } from './execution-control-client.js'

class TestSocket extends EventEmitter {
  readonly _handle={fd:100}
  readonly packets:Buffer[]=[]
  destroyed=false
  holdWrites=false
  write(bytes:Buffer,callback:(error?:Error)=>void) { this.packets.push(Buffer.from(bytes));if(!this.holdWrites)callback();return true }
  setTimeout(_ms:number,_callback:()=>void) { return this }
  destroy() { if(!this.destroyed){this.destroyed=true;this.emit('close')}return this }
  socket() { return this as unknown as Socket }
  request(value:unknown) { this.emit('data',packet(value)) }
  replies() { return this.packets.map(bytes=>JSON.parse(bytes.subarray(4).toString())) }
}
function packet(value:unknown) {
  const bytes=Buffer.from(JSON.stringify(value)),header=Buffer.alloc(4);header.writeUInt32BE(bytes.length)
  return Buffer.concat([header,bytes])
}
const generation='aeeb87be-cab1-45c1-a0d0-55da19ba751e'
const base={version:1,id:1,generation,method:'get_status'}
const peer={pid:123,parent:12,started:'start-1',owner:'62001',executable:'/opt/crabot/node'}
const limits:ExecutionControlLimits={connections:4,connectionsPerUid:2,inFlight:4,inFlightPerUid:2,inFlightPerConnection:2,
  frameBytes:65536,pendingBytes:131080,requestMs:40,idleMs:5000,requestsPerSecond:30,requestsPerUidSecond:20}
const servers:ExecutionControlServer[]=[]
afterEach(async()=>{await Promise.all(servers.splice(0).map(server=>server.close()));vi.useRealTimers()})
function fixture(overrides:Partial<ExecutionControlLimits>={}, save?: ConstructorParameters<typeof ExecutionControlDispatch>[2],
  canConfirm?: ConstructorParameters<typeof ExecutionControlDispatch>[3],
  turn?: ConstructorParameters<typeof ExecutionControlDispatch>[4]) {
  const native={inspectProcess:vi.fn(()=>({...peer})),inspectProcessArguments:vi.fn(()=>[peer.executable,'/opt/crabot/core.js'])}
  const managed=vi.fn(()=>true)
  const authority=new ExecutionControlAuthority(native,()=>[{uid:62001,data_dir:'/home/a/.crabot/data-100',enabled:true}],peer.executable,'/opt/crabot/core.js','boot-1',managed)
  const actor=authority.authorize(peer)
  const record={domain_id:'a-domain',execution_id:'work',owner:actor.owner,commitment_id:'private',sandbox_id:'private',state:'ready' as const,stop_requested:false}
  const operations:ExecutionControlOperations={status:vi.fn(async()=>({state:'not_ready' as const,reason_codes:['BACKEND_UNAVAILABLE' as const]})),
    assertWorkAllowed:vi.fn(async()=>{}),create:vi.fn(async()=>record),findDomain:vi.fn(async()=>record),findExecution:vi.fn(async()=>record),
    stop:vi.fn(async()=>({...record,state:'stopped' as const,stop_requested:true})),write:vi.fn(async()=>{}),
    read:vi.fn(async()=>({chunks:[],next_offset:0,eof:false,exit_code:null})),unknown:vi.fn(),disconnected:vi.fn()}
  const inspectPeer=vi.fn(()=>({...peer}))
  const server=new ExecutionControlServer(generation,authority,inspectPeer,new ExecutionControlDispatch(operations,undefined,save,canConfirm,turn),{...limits,...overrides})
  servers.push(server)
  const socket=()=>{const socket=new TestSocket();server.accept(socket.socket());return socket}
  return {server,socket,native,inspectPeer,operations,managed,owner:actor.owner}
}
const settle=async()=>{for(let n=0;n<20;n++)await Promise.resolve()}

it('leaves request capacity for management during a burst of turn requests', async () => {
  const turn = { action: 'request', turn_id: generation }
  const waiting = { state: 'waiting' as const, turn_id: generation, retry_after_ms: 1500 }
  const take = vi.fn(() => waiting)
  const f = fixture({ requestsPerSecond: 4, requestsPerUidSecond: 4 }, undefined, undefined, take)
  const socket = f.socket()
  for (let id = 1; id <= 4; id++) {
    socket.request({ ...base, id, method: 'system_execution_turn', turn })
    await settle()
  }
  socket.request({ ...base, id: 5 })
  await settle()
  expect(socket.replies().map(r => r.ok ? r.result : r.error.code)).toEqual([
    { owner: f.owner, turn: waiting }, { owner: f.owner, turn: waiting }, 'CAPACITY_WAIT', 'CAPACITY_WAIT',
    { owner: f.owner, state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] },
  ])
  expect(take).toHaveBeenCalledTimes(2)
})

it('keeps room inside the turn budget to finish a grant before using management capacity', async () => {
  const request = { action: 'request', turn_id: generation } as const
  const f = fixture({ requestsPerSecond: 8, requestsPerUidSecond: 8 }, undefined, undefined,
    (_owner, params) => params.action === 'finish' ? { state: 'finished', turn_id: params.turn_id }
      : { state: 'waiting', turn_id: params.turn_id, retry_after_ms: 1000 })
  const socket = f.socket()
  for (let id = 1; id <= 5; id++) {
    socket.request({ ...base, id, method: 'system_execution_turn', turn: id === 5 ? { ...request, action: 'finish' } : request })
    await settle()
  }
  socket.request({ ...base, id: 6 })
  await settle()
  expect(socket.replies().map(r => r.ok ? r.result.turn?.state ?? r.result.state : r.error.code))
    .toEqual(['waiting', 'waiting', 'waiting', 'CAPACITY_WAIT', 'finished', 'not_ready'])
})

describe('original setting connection', () => {
  const setting = { installation_id: generation, owner: peer.owner, desired_policy: 'enabled' as const,
    running_policy: 'disabled' as const, settings_revision: 2 }
  const request = () => ({ ...base, method: 'save_user_sandbox_setting', change: {
    installation_id: generation, owner: peer.owner, challenge_id: '11111111-1111-4111-8111-111111111111',
    expires_at: Date.now() + 5000, expected_revision: 1, desired_policy: 'enabled', admin_runtime_id: 'admin',
    human_session: 'f'.repeat(64) } })
  function setup() {
    const written = vi.fn()
    const f = fixture({}, async (_context, change, proof) => {
      await proof.verify()
      proof.signal.throwIfAborted()
      written(change)
      return setting
    })
    const socket = f.socket(), input = request()
    const reply = () => ({ version: 1, id: 1, generation, check_id: socket.replies()[0]?.check_id,
      result: { verified: true, human_session: input.change.human_session } })
    return { ...f, socket, input, written, reply }
  }
  it.each(['valid','unavailable','wrong receipt','new connection','replay','logout','cancel','extra','timeout'])(
    'allows only the confirmed save on the original connection (%s)', async cause => {
      vi.useFakeTimers()
      const input = request(), committed = vi.fn()
      input.method = 'confirm_disable_user_sandbox'
      input.change.desired_policy = 'disabled'
      const confirmation = { challenge_id: input.change.challenge_id, receipt: 'native-receipt' }
      const f = fixture({}, async (_context, change, proof) => {
        await proof.verify()
        await proof.verify()
        await proof.confirm!(confirmation)
        await proof.verify()
        proof.signal.throwIfAborted()
        committed(change)
        return { ...setting, desired_policy: 'disabled', running_policy: 'enabled' }
      }, () => cause !== 'unavailable')
      const socket = f.socket()
      socket.request(input); await settle()
      if (cause === 'unavailable') {
        expect(socket.replies()[0]?.ok).toBe(false)
        expect(committed).not.toHaveBeenCalled()
        return
      }
      const checks: string[] = []
      const prove = async () => {
        const check = socket.replies().at(-1)
        expect(check?.method).toBe('verify_user_sandbox_human')
        expect(checks).not.toContain(check.check_id)
        checks.push(check.check_id)
        socket.request({ version: 1, id: 1, generation, check_id: check.check_id,
          result: { verified: true, human_session: input.change.human_session } })
        await settle()
      }
      await prove(); await prove()
      expect(socket.replies()[2]).toEqual({ ...base, method: input.method, confirmation })
      expect(committed).not.toHaveBeenCalled()
      const save = { ...input, method: 'save_user_sandbox_setting', confirmation: { ...confirmation } }
      if (cause === 'wrong receipt') save.confirmation.receipt = 'other'
      if (cause === 'extra') Object.assign(save, { arbitrary: true })
      if (cause === 'logout') f.managed.mockReturnValue(false)
      if (cause === 'cancel') socket.destroy()
      if (cause === 'timeout') await vi.advanceTimersByTimeAsync(50)
      if (cause === 'new connection') {
        const other = f.socket()
        other.request(save); await settle()
        expect(other.destroyed).toBe(true)
        socket.destroy()
      }
      socket.request(save)
      if (cause === 'replay') socket.request(save)
      await settle()
      if (cause === 'valid') {
        await prove()
        expect(committed).toHaveBeenCalledTimes(1)
        expect(socket.replies().at(-1)).toMatchObject({ ok: true, result: { setting: { desired_policy: 'disabled' } } })
        socket.request(save); await settle()
        expect(committed).toHaveBeenCalledTimes(1)
      } else {
        expect(socket.destroyed).toBe(true)
        expect(committed).not.toHaveBeenCalled()
      }
      expect(f.operations.assertWorkAllowed).not.toHaveBeenCalled()
      expect(f.operations.unknown).not.toHaveBeenCalled()
    })
  it('checks the original Admin request once on the same wire and never allocates work', async () => {
    const f = setup()
    f.socket.request(f.input); await settle()
    expect(f.written).not.toHaveBeenCalled()
    expect(f.socket.replies()).toEqual([{ version: 1, id: 1, generation, method: 'verify_user_sandbox_human',
      params: { challenge_id: f.input.change.challenge_id }, check_id: expect.any(String) }])
    f.socket.request(f.reply()); await settle()
    expect(f.socket.replies()[1]).toEqual({ version: 1, id: 1, ok: true, result: { runtime: f.owner, setting } })
    expect(f.written).toHaveBeenCalledWith(f.input.change)
    expect(f.operations.assertWorkAllowed).not.toHaveBeenCalled()
    f.socket.request(f.input); await settle()
    expect(f.written).toHaveBeenCalledTimes(1)
  })
  it.each(['login','other check','extra','expired peer','disconnect','timeout'])('refuses %s during verification', async cause => {
    vi.useFakeTimers()
    const f = setup()
    f.socket.request(f.input); await settle()
    expect(f.socket.replies()[0]?.method).toBe('verify_user_sandbox_human')
    const answer = f.reply()
    if (cause === 'login') answer.result.human_session = '0'.repeat(64)
    if (cause === 'other check') answer.check_id = generation
    if (cause === 'extra') Object.assign(answer, { target: 'agent' })
    if (cause === 'expired peer') f.managed.mockReturnValue(false)
    if (cause === 'disconnect') f.socket.destroy()
    if (cause === 'timeout') await vi.advanceTimersByTimeAsync(50)
    f.socket.request(answer); await settle()
    expect(f.written).not.toHaveBeenCalled()
    expect(f.operations.unknown).not.toHaveBeenCalled()
  })
  it('rejects a disable request, self-signed proof, foreign owner and expired challenge before asking the Admin', async () => {
    for (const patch of [{ desired_policy: 'disabled' }, { confirmation: true }, { owner: '62002' }, { expires_at: Date.now() - 1 }]) {
      const f = setup()
      Object.assign(f.input.change, patch)
      f.socket.request(f.input); await settle()
      expect(f.socket.replies().some(x => x.method)).toBe(false)
      expect(f.written).not.toHaveBeenCalled()
    }
  })
  it('propagates disconnection to the writer even when the login reply was already on the wire', async () => {
    const f = setup()
    f.socket.request(f.input); await settle()
    expect(f.socket.replies()[0].method).toBe('verify_user_sandbox_human')
    f.socket.request(f.reply())
    f.socket.destroy()
    await settle()
    expect(f.written).not.toHaveBeenCalled()
  })
})

describe('bounded execution wire',()=>{
  it('accepts split headers, split UTF8 and multiple frames without changing bytes',()=>{
    const socket=new TestSocket(),messages:unknown[]=[],closed=vi.fn()
    new ExecutionControlWire(socket.socket(),1024,2048,value=>messages.push(value),closed)
    const bytes=Buffer.concat([packet({text:'你好'}),packet({text:'next'})])
    for(const byte of bytes)socket.emit('data',Buffer.from([byte]))
    expect(messages).toEqual([{text:'你好'},{text:'next'}]);expect(closed).not.toHaveBeenCalled()
  })
  it('rejects zero/oversized bodies and invalid UTF8 before dispatch',()=>{
    for(const bytes of [Buffer.from([0,0,0,0]),Buffer.from([0,1,0,0]),Buffer.from([0,0,0,2,0xff,0xff])]) {
      const socket=new TestSocket(),message=vi.fn(),closed=vi.fn()
      new ExecutionControlWire(socket.socket(),1024,2048,message,closed);socket.emit('data',bytes)
      expect(socket.destroyed).toBe(true);expect(message).not.toHaveBeenCalled();expect(closed).toHaveBeenCalledTimes(1)
    }
  })
  it('bounds pending writes and settles them on close',async()=>{
    const socket=new TestSocket();socket.holdWrites=true
    const wire=new ExecutionControlWire(socket.socket(),32,36,()=>{},()=>{})
    const pending=wire.send({text:'x'.repeat(16)})
    await expect(wire.send({text:'y'.repeat(16)})).rejects.toThrow('CAPACITY_WAIT')
    wire.close();await expect(pending).rejects.toThrow('SERVICE_UNAVAILABLE')
  })
})

describe('execution control sessions',()=>{
  it('rejects missing, nonfinite and excessive capacity limits',()=>{
    for(const overrides of [{inFlight:undefined},{inFlight:Infinity},{frameBytes:1024*1024+1}]) {
      expect(()=>fixture(overrides)).toThrow('Finite execution control limits required')
    }
  })
  it('uses native peer identity and rejects a process replacement before dispatch',async()=>{
    const f=fixture(),socket=f.socket()
    expect(f.inspectPeer).toHaveBeenCalledWith(100)
    f.native.inspectProcess.mockReturnValue({...peer,started:'replacement'})
    socket.request(base);await settle()
    expect(socket.destroyed).toBe(true);expect(f.operations.status).not.toHaveBeenCalled()
  })
  it('rejects stale generation, replay ids and extra owner fields',async()=>{
    for(const request of [{...base,generation:'old'}, {...base,id:2}, {...base,owner:'62002'}]) {
      const f=fixture(),socket=f.socket();socket.request(request);await settle()
      expect(socket.destroyed).toBe(true);expect(f.operations.status).not.toHaveBeenCalled()
    }
    const f=fixture(),socket=f.socket();socket.request(base);await settle();socket.request(base)
    expect(socket.destroyed).toBe(true);expect(f.operations.status).toHaveBeenCalledTimes(1)
  })
  it('caps connections per UID and reports only sanitized fixed error codes',async()=>{
    const f=fixture(),first=f.socket(),second=f.socket(),third=f.socket()
    expect(first.destroyed).toBe(false);expect(second.destroyed).toBe(false);expect(third.destroyed).toBe(true)
    vi.mocked(f.operations.status).mockRejectedValueOnce(new Error('secret-token-and-host-path'))
    first.request(base);await settle()
    expect(first.replies()).toEqual([{version:1,id:1,ok:false,error:{code:'SERVICE_UNAVAILABLE'}}])
    vi.mocked(f.operations.status).mockRejectedValueOnce(new ExecutionControlError('raw-secret' as any))
    first.request({...base,id:2});await settle()
    expect(first.replies()[1].error).toEqual({code:'SERVICE_UNAVAILABLE'})
  })
  it('continues charging timed-out work across reconnects until it really settles',async()=>{
    vi.useFakeTimers()
    const f=fixture({inFlightPerUid:1}),first=f.socket()
    let finish!:()=>void
    vi.mocked(f.operations.assertWorkAllowed).mockImplementationOnce(()=>new Promise<void>(resolve=>{finish=resolve}))
    first.request({...base,method:'create_domain',execution_id:'work',profile_id:'mcp',workspace_id:'default'});await settle()
    await vi.advanceTimersByTimeAsync(41)
    expect(first.replies()).toEqual([{version:1,id:1,ok:false,error:{code:'OUTCOME_UNKNOWN'}}])
    expect(f.operations.unknown).toHaveBeenCalledTimes(1)
    first.destroy();const second=f.socket();second.request(base);await settle()
    expect(second.replies()[0].error.code).toBe('CAPACITY_WAIT')
    finish();await settle()
    expect(f.operations.create).not.toHaveBeenCalled()
    second.request({...base,id:2});await settle()
    expect(second.replies()[1].result.state).toBe('not_ready')
    expect(f.operations.unknown).toHaveBeenCalledTimes(1)
  })
  it('charges timed-out metadata confirmation without stopping or replaying business',async()=>{
    vi.useFakeTimers()
    const f=fixture({inFlightPerUid:1}),first=f.socket();let finish!:()=>void
    const retire=vi.fn(()=>new Promise<void>(resolve=>{finish=resolve}))
    vi.mocked(f.operations.findDomain).mockResolvedValueOnce(null)
    Object.assign(f.operations,{retire})
    first.request({...base,method:'retire_domain',domain_id:'domain-a'});await settle()
    await vi.advanceTimersByTimeAsync(41)
    expect(first.replies()).toEqual([{version:1,id:1,ok:false,error:{code:'OUTCOME_UNKNOWN'}}])
    expect(f.operations.unknown).toHaveBeenCalledTimes(1)
    first.destroy();const second=f.socket();second.request(base);await settle()
    expect(second.replies()[0].error.code).toBe('CAPACITY_WAIT')
    finish();await settle()
    second.request({...base,id:2});await settle()
    expect(second.replies()[1].result.state).toBe('not_ready')
    expect(f.operations.create).not.toHaveBeenCalled();expect(f.operations.stop).not.toHaveBeenCalled()
    expect(retire).toHaveBeenCalledTimes(1)
  })
  it('does not dispatch after managed birth is revoked during an admission wait',async()=>{
    const f=fixture(),socket=f.socket();let finish!:()=>void
    vi.mocked(f.operations.assertWorkAllowed).mockImplementationOnce(()=>new Promise<void>(resolve=>{finish=resolve}))
    socket.request({...base,method:'create_domain',execution_id:'work',profile_id:'mcp',workspace_id:'default'});await settle()
    f.managed.mockReturnValue(false);finish();await settle()
    expect(f.operations.create).not.toHaveBeenCalled()
    expect(socket.replies()[0].ok).toBe(false)
  })
  it('marks a dispatched mutation unknown on disconnect without stopping siblings',async()=>{
    const f=fixture(),first=f.socket(),sibling=f.socket()
    let finish!:()=>void
    vi.mocked(f.operations.create).mockImplementationOnce(()=>new Promise(resolve=>{finish=()=>resolve({domain_id:'late',execution_id:'work',owner:{instance_id:'late',runtime_id:'late'},commitment_id:'late',sandbox_id:'late',state:'preparing',stop_requested:false})}))
    first.request({...base,method:'create_domain',execution_id:'work',profile_id:'mcp',workspace_id:'default'});await settle()
    first.destroy();expect(f.operations.unknown).toHaveBeenCalledTimes(1)
    sibling.request(base);await settle()
    expect(sibling.destroyed).toBe(false);expect(sibling.replies()[0].result.state).toBe('not_ready')
    expect(f.operations.stop).not.toHaveBeenCalled()
    finish();await settle();expect(first.replies()).toEqual([])
  })
  it('holds shutdown open while a dispatched operation has not settled',async()=>{
    const f=fixture(),socket=f.socket();let finish!:()=>void
    vi.mocked(f.operations.status).mockImplementationOnce(()=>new Promise(resolve=>{finish=()=>resolve({state:'not_ready',reason_codes:['BACKEND_UNAVAILABLE']})}))
    socket.request(base);await settle()
    let closed=false;const closing=f.server.close().then(()=>{closed=true})
    await settle();expect(closed).toBe(false);expect(socket.destroyed).toBe(true)
    finish();await closing;expect(closed).toBe(true)
  })
  it('rate-limits one UID without dispatching excess work',async()=>{
    const f=fixture({requestsPerUidSecond:1}),socket=f.socket()
    socket.request(base);await settle();socket.request({...base,id:2});await settle()
    expect(socket.replies()[1].error.code).toBe('CAPACITY_WAIT');expect(f.operations.status).toHaveBeenCalledTimes(1)
  })

  it.each(['MCP handshake','desktop viewer'])('fits a normal %s in the existing Root rate budget',async workload=>{
    const desktop=workload==='desktop viewer'
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval','Date','performance']})
    const f=fixture({inFlightPerUid:4,inFlightPerConnection:3}),socket=f.socket(),readiness=f.socket()
    vi.mocked(f.operations.status).mockResolvedValue({state:'ready',reason_codes:[]})
    const output=Buffer.from('sandbox reply\n')
    vi.mocked(f.operations.read).mockImplementation(async(_context,_record,offset)=>{
      if(desktop || offset===0 && vi.mocked(f.operations.write).mock.calls.length>1) {
        return {chunks:[{stream:'stdout',offset,data_base64:output.toString('base64')}],next_offset:offset+output.length,eof:false,exit_code:null}
      }
      return {chunks:[],next_offset:offset,eof:false,exit_code:null}
    })
    let readinessId=0
    const readinessTimer=setInterval(()=>readiness.request({...base,id:++readinessId}),200)
    let id=0
    const client:Awaited<ReturnType<typeof connectExecutionControl>>={
      close:()=>{socket.destroy()},
      call:async command=>{
        const requestId=++id
        socket.request({...base,...command,id:requestId})
        await settle()
        const reply=socket.replies().find(response=>response.id===requestId)
        if(!reply)throw new Error('Missing Root reply for request '+requestId)
        if(!reply.ok)throw new ExecutionControlError(reply.error.code)
        return reply.result
      },
    }
    const methods=desktop
      ? ['view_open',...Array<string>(8).fill('view_input'),'view_close']
      : ['initialize','notifications/initialized','tools/list','tools/call']
    const received:Buffer[]=[]
    const exchange=async()=>{
      await client.call({method:'get_status'})
      const channel=await ExecutionDomainChannel.open(client,f.owner,{execution_id:'work',profile_id:'mcp',workspace_id:'default'},
        {version:1,argv:['node','mcp.js'],cwd:'/workspace',env:{}},
        {inputBytes:65536,outputBytes:65536,pollMs:desktop?managedDesktopControlPollMs:100,openMs:45000,closeMs:45000,checks:8})
      try {
        await channel.assertCurrent() // Core publishes the prepared channel.
        await channel.assertCurrent() // Agent claims it.
        channel.stdout.on('data',bytes=>received.push(bytes));channel.stderr.resume()
        for(const method of methods) {
          if(!desktop) {
            await channel.assertCurrent() // SDK transport before a send.
            await channel.assertCurrent() // Core broker before accepting input.
          }
          const bytes=Buffer.from(JSON.stringify({jsonrpc:'2.0',method})+'\n')
          await new Promise<void>((resolve,reject)=>channel.stdin.write(bytes,error=>error?reject(error):resolve()))
          await new Promise(resolve=>setTimeout(resolve,100))
        }
      } finally { await channel.close() }
    }
    const outcome=exchange().catch((error:unknown)=>error)
    try { await vi.advanceTimersByTimeAsync(10000) }
    finally { clearInterval(readinessTimer) }
    expect(readiness.replies().filter(reply=>!reply.ok)).toEqual([])
    expect(socket.replies().filter(reply=>!reply.ok)).toEqual([])
    expect(await outcome).toBeUndefined()
    expect(vi.mocked(f.operations.write).mock.calls.slice(1).map(([, ,bytes])=>JSON.parse(bytes.toString()).method)).toEqual(methods)
    if(desktop) {
      expect(received.length).toBeGreaterThan(1)
      expect(received.every(chunk=>chunk.equals(output))).toBe(true)
    } else {
      expect(Buffer.concat(received)).toEqual(output)
    }
    expect(f.operations.stop).toHaveBeenCalledTimes(1)
  })
})
