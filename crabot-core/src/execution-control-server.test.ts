import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionControlAuthority } from './execution-control-authority.js'
import { ExecutionControlDispatch, type ExecutionControlOperations } from './execution-control-dispatch.js'
import { ExecutionControlServer, type ExecutionControlLimits } from './execution-control-server.js'
import { ExecutionControlWire } from './execution-control-wire.js'
import { ExecutionControlError } from './execution-control-protocol.js'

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
function fixture(overrides:Partial<ExecutionControlLimits>={}) {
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
  const server=new ExecutionControlServer(generation,authority,inspectPeer,new ExecutionControlDispatch(operations),{...limits,...overrides})
  servers.push(server)
  const socket=()=>{const socket=new TestSocket();server.accept(socket.socket());return socket}
  return {server,socket,native,inspectPeer,operations,managed}
}
const settle=async()=>{for(let n=0;n<20;n++)await Promise.resolve()}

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
})
