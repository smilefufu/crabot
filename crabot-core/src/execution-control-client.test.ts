import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const mocks=vi.hoisted(()=>({connect:vi.fn(),descriptor:vi.fn()}))
vi.mock('node:net',()=>({createConnection:mocks.connect}))
vi.mock('./execution-control-listener.js',()=>({readExecutionControlDescriptor:mocks.descriptor}))
import { connectExecutionControl } from './execution-control-client.js'

class ClientSocket extends EventEmitter {
  _handle={fd:101}
  packets:Buffer[]=[]
  destroyed=false
  write(bytes:Buffer,callback:()=>void){this.packets.push(bytes);callback();return true}
  destroy(){if(!this.destroyed){this.destroyed=true;this.emit('close')}return this}
  reply(value:unknown){const bytes=Buffer.from(JSON.stringify(value)),head=Buffer.alloc(4);head.writeUInt32BE(bytes.length);this.emit('data',Buffer.concat([head,bytes]))}
}
const server={pid:456,parent:1,owner:'0',started:'boot:start',executable:'/opt/crabot/node'}
const descriptor={version:1,generation:'aeeb87be-cab1-45c1-a0d0-55da19ba751e',socket_name:'test.sock',server}
const limits={inFlight:2,frameBytes:65536,pendingBytes:131080,requestMs:50}
let socket:ClientSocket
beforeEach(()=>{
  socket=new ClientSocket();mocks.descriptor.mockReturnValue(descriptor)
  mocks.connect.mockImplementation(()=>{queueMicrotask(()=>socket.emit('connect'));return socket})
})
afterEach(()=>{socket.destroy();vi.useRealTimers();vi.clearAllMocks()})

it('authenticates exact root socket credentials before sending and preserves generation',async()=>{
  const peer=vi.fn(()=>server),client=await connectExecutionControl('/run/crabot',peer,limits)
  const result=client.call({method:'get_status'})
  expect(peer).toHaveBeenCalledWith(101)
  const request=JSON.parse(socket.packets[0].subarray(4).toString())
  expect(request).toEqual({method:'get_status',version:1,id:1,generation:descriptor.generation})
  socket.reply({version:1,id:1,ok:true,result:{state:'not_ready',reason_codes:['BACKEND_UNAVAILABLE']}})
  await expect(result).resolves.toMatchObject({state:'not_ready'});client.close()
})
it('sends no payload to a peer with another UID or process generation',async()=>{
  for(const peer of [{...server,owner:'62001'},{...server,pid:789},{...server,started:'replacement'}]) {
    await expect(connectExecutionControl('/run/crabot',()=>peer,limits)).rejects.toThrow('SERVICE_UNAVAILABLE')
    expect(socket.packets).toHaveLength(0)
  }
})
it('invalidates an existing channel when protected publication changes',async()=>{
  const client=await connectExecutionControl('/run/crabot',()=>server,limits)
  mocks.descriptor.mockReturnValue({...descriptor,generation:'replacement'})
  await expect(client.call({method:'get_status'})).rejects.toThrow('STALE_INSTANCE')
  expect(socket.packets).toHaveLength(0);expect(socket.destroyed).toBe(true)
})
it('bounds pending requests and returns unknown on a mutating request timeout without retry',async()=>{
  const client=await connectExecutionControl('/run/crabot',()=>server,{...limits,inFlight:1})
  vi.useFakeTimers()
  const creating=client.call({method:'create_domain',execution_id:'work',profile_id:'mcp',workspace_id:'default'})
  const rejection=expect(creating).rejects.toThrow('OUTCOME_UNKNOWN')
  await expect(client.call({method:'get_status'})).rejects.toThrow('CAPACITY_WAIT')
  await vi.advanceTimersByTimeAsync(51);await rejection
  expect(socket.packets).toHaveLength(1);expect(socket.destroyed).toBe(true)
})
it('keeps a lost metadata write distinct from a read without replaying any business bytes',async()=>{
  const client=await connectExecutionControl('/run/crabot',()=>server,limits)
  vi.useFakeTimers()
  const pending=client.call({method:'retire_domain',domain_id:'original'}),rejected=expect(pending).rejects.toThrow('OUTCOME_UNKNOWN')
  await vi.advanceTimersByTimeAsync(51);await rejected
  expect(socket.packets).toHaveLength(1)
  expect(JSON.parse(socket.packets[0].subarray(4).toString()).method).toBe('retire_domain')
})
it('does not expose arbitrary server error text or accept a response for another request',async()=>{
  for(const response of [{version:1,id:1,ok:false,error:{code:'raw-secret'}},{version:1,id:2,ok:true,result:null}]) {
    socket=new ClientSocket()
    const client=await connectExecutionControl('/run/crabot',()=>server,limits)
    const result=client.call({method:'get_status'}),rejection=expect(result).rejects.toThrow('SERVICE_UNAVAILABLE')
    socket.reply(response)
    await rejection;expect(socket.destroyed).toBe(true)
  }
})
