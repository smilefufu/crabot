import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const mocks=vi.hoisted(()=>({connect:vi.fn(),descriptor:vi.fn()}))
vi.mock('node:net',()=>({createConnection:mocks.connect}))
vi.mock('./execution-control-listener.js',()=>({readExecutionControlDescriptor:mocks.descriptor}))
import { connectExecutionStartup } from './execution-startup-client.js'

class Channel extends EventEmitter {
  _handle={fd:101};destroyed=false;packets:unknown[]=[]
  write(bytes:Buffer,done:()=>void){this.packets.push(JSON.parse(bytes.subarray(4).toString()));done();return true}
  destroy(){if(!this.destroyed){this.destroyed=true;this.emit('close')}return this}
  reply(result:unknown){const bytes=Buffer.from(JSON.stringify({version:1,id:1,ok:true,result})),head=Buffer.alloc(4);head.writeUInt32BE(bytes.length);this.emit('data',Buffer.concat([head,bytes]))}
}
const server={pid:123,parent:1,owner:'0',started:'original',executable:'/opt/node'}
const generation='a0000000-0000-4000-8000-000000000001',startup_id='b0000000-0000-4000-8000-000000000001'
const limits={inFlight:1,frameBytes:8192,pendingBytes:16392,requestMs:50}
const state={uid:62001,instance_id:'a'.repeat(64),phase:'idle',startup_id:null,controller:null,work_settled:true}
let channel:Channel
beforeEach(()=>{
  channel=new Channel();mocks.descriptor.mockReturnValue({version:1,generation,socket_name:'s-'+generation+'.sock',server})
  mocks.connect.mockImplementation(()=>{queueMicrotask(()=>channel.emit('connect'));return channel})
})
afterEach(()=>{channel.destroy();vi.clearAllMocks();vi.useRealTimers()})
it('sends only a strictly parsed startup frame after authenticating root',async()=>{
  const client=await connectExecutionStartup('/run/startup',()=>server,limits)
  const request=client.call({method:'get_core',uid:62001});channel.reply(state)
  expect(await request).toEqual(state)
  expect(channel.packets).toEqual([{method:'get_core',uid:62001,version:1,id:1,generation}]);client.close()
})
it.each([{uid:62002},{work_settled:'true'},{phase:'unknown'},{controller:{pid:9}},{raw_secret:'token'}])('closes on malformed or foreign state %j',async change=>{
  const client=await connectExecutionStartup('/run/startup',()=>server,limits),request=client.call({method:'get_core',uid:62001})
  channel.reply({...state,...change});await expect(request).rejects.toThrow('SERVICE_UNAVAILABLE');expect(channel.destroyed).toBe(true)
})
it('rejects a non-original controller body or an unconfirmed stop as unknown, without resending',async()=>{
  const client=await connectExecutionStartup('/run/startup',()=>server,limits),request=client.call({method:'stop_core',uid:62001,startup_id})
  channel.reply({...state,work_settled:false});await expect(request).rejects.toThrow('OUTCOME_UNKNOWN');expect(channel.packets).toHaveLength(1)
})
it('accepts a controller-only proof separately from lifecycle state',async()=>{
  const client=await connectExecutionStartup('/run/startup',()=>server,limits),request=client.call({method:'check_controller',uid:62001})
  const proof={verified:true,instance_id:state.instance_id,startup_id};channel.reply(proof)
  expect(await request).toEqual(proof);client.close()
})
it('accepts a separate exact prepared receipt without requiring a Core birth',async()=>{
  const client=await connectExecutionStartup('/run/startup',()=>server,limits),request=client.call({method:'prepare_instance',uid:62001})
  const result={uid:62001,instance_id:state.instance_id,prepared:true};channel.reply(result)
  expect(await request).toEqual(result);client.close()
})
it.each([{uid:62002},{prepared:false},{raw_secret:'private'}])('keeps malformed prepare receipt unknown with no retry %j',async change=>{
  const client=await connectExecutionStartup('/run/startup',()=>server,limits),request=client.call({method:'prepare_instance',uid:62001})
  channel.reply({uid:62001,instance_id:state.instance_id,prepared:true,...change})
  await expect(request).rejects.toThrow('OUTCOME_UNKNOWN');expect(channel.packets).toHaveLength(1);expect(channel.destroyed).toBe(true)
})
it.each([true,false])('accepts a closed recovery receipt with prepared=%s independently from a live Core',async prepared=>{
  const client=await connectExecutionStartup('/run/startup',()=>server,limits),request=client.call({method:'recover_instance',uid:62001})
  const result={uid:62001,instance_id:state.instance_id,settled:true,prepared};channel.reply(result)
  expect(await request).toEqual(result);expect(channel.packets).toHaveLength(1);client.close()
})
it.each([{uid:62002},{settled:false},{prepared:'false'},{raw_secret:'private'}])('keeps malformed recovery receipt unknown and never replays %j',async change=>{
  const client=await connectExecutionStartup('/run/startup',()=>server,limits),request=client.call({method:'recover_instance',uid:62001})
  channel.reply({uid:62001,instance_id:state.instance_id,settled:true,prepared:true,...change})
  await expect(request).rejects.toThrow('OUTCOME_UNKNOWN');expect(channel.packets).toHaveLength(1);expect(channel.destroyed).toBe(true)
})
