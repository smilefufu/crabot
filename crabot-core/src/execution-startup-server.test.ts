import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { ExecutionStartupServer } from './execution-startup-server.js'
import type { ExecutionStartupControl } from './execution-startup-control.js'
import type { ExecutionControlLimits } from './execution-control-server.js'

class Channel extends EventEmitter {
  _handle={fd:101};destroyed=false;packets:unknown[]=[]
  write(bytes:Buffer,done:()=>void){this.packets.push(JSON.parse(bytes.subarray(4).toString()));done();return true}
  destroy(){if(!this.destroyed){this.destroyed=true;this.emit('close')}return this}
  setTimeout(){return this}
  request(value:unknown){const bytes=Buffer.from(JSON.stringify(value)),head=Buffer.alloc(4);head.writeUInt32BE(bytes.length);this.emit('data',Buffer.concat([head,bytes]))}
}
const generation='a0000000-0000-4000-8000-000000000001',peer={pid:123,parent:1,owner:'62001',started:'original',executable:'/opt/node'}
const frame={version:1,id:1,generation,method:'get_core',uid:62001}
const limits:ExecutionControlLimits={connections:2,connectionsPerUid:2,inFlight:2,inFlightPerUid:2,inFlightPerConnection:1,
  frameBytes:8192,pendingBytes:16392,requestMs:10,idleMs:1000,requestsPerSecond:10,requestsPerUidSecond:10}
const servers:ExecutionStartupServer[]=[]
afterEach(async()=>{await Promise.all(servers.splice(0).map(s=>s.close()));vi.useRealTimers()})
const settle=async()=>{for(let i=0;i<30;i++)await Promise.resolve()}
function fixture(){
  const control={authorize:vi.fn(()=>({uid:62001,instance_id:'a'.repeat(64),peer})),revalidate:vi.fn(()=>{}),call:vi.fn(async()=>({value:'state'}))}
  const server=new ExecutionStartupServer(generation,control as unknown as ExecutionStartupControl,()=>peer,limits);servers.push(server)
  const channel=()=>{const c=new Channel();server.accept(c as unknown as Socket);return c}
  return {control,server,channel}
}
it('does not accept business methods, unknown fields or repeated request ids',async()=>{
  for(const change of [{method:'create_domain'},{command:'id'},{generation:'old'}]){
    const f=fixture(),c=f.channel();c.request({...frame,...change});await settle()
    expect(c.destroyed).toBe(true);expect(f.control.call).not.toHaveBeenCalled()
  }
  const f=fixture(),c=f.channel();c.request(frame);await settle();c.request(frame);await settle()
  expect(f.control.call).toHaveBeenCalledOnce();expect(c.destroyed).toBe(true)
})
it.each(['start_core','prepare_instance','recover_instance'])('keeps real %s work charged after timeout and drains before releasing the service',async method=>{
  vi.useFakeTimers();const f=fixture(),c=f.channel();let finish!:(value:{value:string})=>void
  f.control.call.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  c.request({...frame,method});await settle()
  await vi.advanceTimersByTimeAsync(11)
  expect(c.packets).toContainEqual({version:1,id:1,ok:false,error:{code:'OUTCOME_UNKNOWN'}})
  c.request({...frame,id:2});await settle()
  expect(c.packets).toContainEqual({version:1,id:2,ok:false,error:{code:'CAPACITY_WAIT'}})
  let closed=false;const closing=f.server.close().then(()=>{closed=true});await settle();expect(closed).toBe(false)
  finish({value:'settled'});await closing;expect(closed).toBe(true);expect(f.control.call).toHaveBeenCalledOnce()
})
it('revokes a replaced OS peer before dispatch and does not leak internal errors',async()=>{
  const f=fixture(),c=f.channel();f.control.revalidate.mockImplementation(()=>{throw new Error('private identity')})
  c.request(frame);await settle();expect(c.destroyed).toBe(true);expect(f.control.call).not.toHaveBeenCalled()
  const other=fixture(),d=other.channel();other.control.call.mockRejectedValueOnce(new Error('private backend token'))
  d.request({...frame,method:'start_core'});await settle()
  expect(d.packets).toEqual([{version:1,id:1,ok:false,error:{code:'OUTCOME_UNKNOWN'}}])
})
it('rejects incomplete capacity profiles rather than disabling a limit',()=>{
  const f=fixture()
  expect(()=>new ExecutionStartupServer(generation,f.control as unknown as ExecutionStartupControl,()=>peer,{} as ExecutionControlLimits)).toThrow('Finite startup limits')
  expect(()=>new ExecutionStartupServer(generation,f.control as unknown as ExecutionStartupControl,()=>peer,{...limits,inFlightPerUid:1})).toThrow('Startup observation capacity')
})
it.each(['start_core','recover_instance'])('reserves bounded observation while %s holds the mutation slot',async method=>{
  const f=fixture(),start=f.channel(),controller=f.channel();let finish!:(value:{value:string})=>void
  f.control.call.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  start.request({...frame,method});await settle()
  controller.request({...frame,method});await settle()
  expect(controller.packets).toContainEqual({version:1,id:1,ok:false,error:{code:'CAPACITY_WAIT'}})
  controller.request({...frame,id:2,method:method==='start_core'?'check_controller':'get_core'});await settle()
  expect(f.control.call).toHaveBeenCalledTimes(2)
  finish({value:'started'});await settle()
})
