import { Duplex } from 'node:stream'
import type { Socket } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const mock=vi.hoisted(()=>({connect:vi.fn()}))
vi.mock('node:net',()=>({createConnection:mock.connect}))
import { ExecutionBridgeClient } from './execution-bridge-client.js'
import { ExecutionBridgeServer } from './execution-bridge-server.js'
import { parseExecutionBridgeRequest } from './execution-bridge-protocol.js'
import type { ExecutionControlOutput } from './execution-control-types.js'

class MemorySocket extends Duplex {
  peer?:MemorySocket
  readonly _handle={fd:123}
  sent=0
  _read(){}
  _write(chunk:Buffer,_encoding:BufferEncoding,callback:(error?:Error|null)=>void){this.sent+=chunk.length;queueMicrotask(()=>{if(!this.peer!.destroyed)this.peer!.push(Buffer.from(chunk))});callback()}
  _destroy(error:Error|null,callback:(error?:Error|null)=>void){if(!this.peer!.destroyed)this.peer!.push(null);callback(error)}
  socket(){return this as unknown as Socket}
}
const domain='70000000-0000-4000-8000-000000000001',token='a'.repeat(64)
const limits={frameBytes:65536,pendingBytes:131080,requestMs:50,inFlight:2}
const clients:ExecutionBridgeClient[]=[],servers:ExecutionBridgeServer[]=[]
let pairs:Array<{client:MemorySocket;server:MemorySocket}>
beforeEach(()=>{pairs=[]})
afterEach(()=>{for(const client of clients.splice(0))client.close();for(const server of servers.splice(0))server.close();vi.useRealTimers();vi.clearAllMocks()})
function fixture() {
  const pipe={write:vi.fn(async(_bytes:Buffer)=>{}),read:vi.fn((_offset:number,_max:number):ExecutionControlOutput=>({chunks:[],next_offset:0,eof:false,exit_code:null})),close:vi.fn()}
  const open=vi.fn(async()=>pipe)
  const server=new ExecutionBridgeServer(domain,token,open,{...limits,connections:4,authMs:50,requestsPerSecond:128});servers.push(server)
  mock.connect.mockImplementation(()=>{
    const client=new MemorySocket(),accepted=new MemorySocket();client.peer=accepted;accepted.peer=client
    pairs.push({client,server:accepted});server.accept(accepted.socket())
    queueMicrotask(()=>client.emit('connect'));return client
  })
  const verify=vi.fn(async(fd:number)=>{expect(fd).toBe(123)}),unknown=vi.fn()
  const connect=async(mode:'owner'|'observe'='owner',secret=token)=>{
    const client=await ExecutionBridgeClient.connect('/private/domain/control.sock',verify,domain,secret,mode,limits,unknown)
    clients.push(client);return client
  }
  return {server,pipe,open,verify,unknown,connect}
}
const settle=async()=>{for(let n=0;n<40;n++)await Promise.resolve()}

describe('private per-domain bridge protocol',()=>{
  it.each([
    {version:1,id:1,method:'authenticate',domain_id:domain,token,mode:'owner',owner:'other'},
    {version:1,id:1,method:'write',data_base64:'eB=='},
    {version:1,id:1,method:'read',offset:0,max_bytes:32769},
    {version:1,id:1,method:'execute_host',command:'sudo'},
  ])('rejects extra authority and unsupported/unbounded input %#',request=>expect(()=>parseExecutionBridgeRequest(request)).toThrow('INVALID_REQUEST'))

  it('authenticates the exact original socket peer before sending its domain credential',async()=>{
    const f=fixture(),client=await f.connect()
    expect(f.verify).toHaveBeenCalledTimes(1);expect(f.open).toHaveBeenCalledTimes(1)
    await client.write(Buffer.from('中文'))
    expect(f.pipe.write).toHaveBeenCalledWith(Buffer.from('中文'))
    expect(await client.read(0,32)).toEqual({chunks:[],next_offset:0,eof:false,exit_code:null})
  })
  it('does not send a token or start a pipe when the original-domain peer proof fails',async()=>{
    const f=fixture();f.verify.mockRejectedValueOnce(new Error('wrong OS domain'))
    await expect(f.connect()).rejects.toThrow('SERVICE_UNAVAILABLE')
    expect(pairs[0].client.sent).toBe(0);expect(f.open).not.toHaveBeenCalled()
  })
  it('rejects another domain credential without spawning user work',async()=>{
    const f=fixture()
    await expect(f.connect('owner','b'.repeat(64))).rejects.toThrow()
    expect(f.open).not.toHaveBeenCalled()
  })
  it('allows observe-only attachment without creating a new pipe or gaining input',async()=>{
    const f=fixture(),observer=await f.connect('observe')
    expect(f.open).not.toHaveBeenCalled()
    await expect(observer.read(0,32)).rejects.toThrow('NOT_READY')
    const owner=await f.connect()
    await owner.write(Buffer.from('one'))
    await expect(observer.write(Buffer.from('forged'))).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.pipe.write).toHaveBeenCalledTimes(1)
    expect(await observer.read(0,32)).toMatchObject({eof:false,exit_code:null})
  })
  it('never recreates or resumes a lost owner connection, while observation remains available',async()=>{
    const f=fixture(),owner=await f.connect();owner.close();await settle()
    await expect(f.connect()).rejects.toThrow('OUTCOME_UNKNOWN')
    const observer=await f.connect('observe');await observer.read(0,32)
    expect(f.open).toHaveBeenCalledTimes(1);expect(f.pipe.close).not.toHaveBeenCalled()
  })
  it('does not free or stop the original work on write timeout, and ignores the late result',async()=>{
    const f=fixture(),owner=await f.connect();vi.useFakeTimers()
    let finish!:()=>void
    f.pipe.write.mockImplementationOnce(()=>new Promise<void>(resolve=>{finish=resolve}))
    const writing=owner.write(Buffer.from('one')),rejected=expect(writing).rejects.toThrow('OUTCOME_UNKNOWN')
    await settle();await vi.advanceTimersByTimeAsync(51);await rejected
    finish();await settle()
    expect(f.pipe.write).toHaveBeenCalledTimes(1);expect(f.pipe.close).not.toHaveBeenCalled()
    expect(f.unknown).toHaveBeenCalledTimes(1)
  })
  it('disposes a pipe that finishes opening after the bridge is already stopped',async()=>{
    const f=fixture();let finish!:(value:typeof f.pipe)=>void
    f.open.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const connecting=f.connect(),rejected=expect(connecting).rejects.toThrow()
    await vi.waitFor(()=>expect(f.open).toHaveBeenCalledTimes(1),{timeout:100,interval:1})
    f.server.close();finish(f.pipe);await rejected;await settle()
    expect(f.pipe.close).toHaveBeenCalledTimes(1)
  })
  it('rejects invalid output evidence before it can pass through privileged code',async()=>{
    const f=fixture(),owner=await f.connect()
    f.pipe.read.mockReturnValueOnce({chunks:[],next_offset:20,eof:true,exit_code:0})
    await expect(owner.read(0,32)).rejects.toThrow('SERVICE_UNAVAILABLE')
    expect(f.unknown).toHaveBeenCalledTimes(1)
  })
})
