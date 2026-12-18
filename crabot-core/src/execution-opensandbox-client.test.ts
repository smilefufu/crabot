import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const mock=vi.hoisted(()=>({request:vi.fn()}))
vi.mock('node:http',()=>({default:{request:mock.request}}))
import { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import { ExecutionExecdClient } from './execution-execd-client.js'

class Request extends EventEmitter {
  body?:Buffer
  destroyed=false
  constructor(readonly options:any,readonly respond:(response:any)=>void){super()}
  end(bytes?:Buffer){this.body=bytes}
  destroy(){if(!this.destroyed){this.destroyed=true;this.emit('error',new Error('raw secret backend failure'));this.emit('close')}return this}
  reply(status:number,value:unknown,headers:Record<string,string>={}) {
    const response=Object.assign(new EventEmitter(),{statusCode:status,headers})
    this.respond(response)
    if(value!==undefined)response.emit('data',Buffer.from(JSON.stringify(value)))
    response.emit('end')
  }
}
const id='70000000-0000-4000-8000-000000000001'
const config={port:17680,apiKey:'root-private-key-'.repeat(3),engineSocket:'/run/crabot/platform/engine.sock',timeoutMs:50,maxResponseBytes:65536,maxRequests:2}
let requests:Request[],clients:ExecutionOpenSandboxClient[]
beforeEach(()=>{requests=[];clients=[];mock.request.mockImplementation((options,respond)=>{const request=new Request(options,respond);requests.push(request);return request})})
afterEach(()=>{for(const client of clients)client.close();vi.useRealTimers();vi.clearAllMocks()})
function client(overrides={}) {const result=new ExecutionOpenSandboxClient({...config,...overrides});clients.push(result);return result}

describe('private fixed OpenSandbox routes',()=>{
  it('removes only a full original stopped-container ID on the dedicated engine with fixed nonforce flags',async()=>{
    const connection=client(),removed=connection.removeStoppedContainer('a'.repeat(64))
    expect(requests[0].options).toMatchObject({socketPath:config.engineSocket,method:'DELETE',
      path:'/containers/'+'a'.repeat(64)+'?force=false&v=false&link=false'})
    expect(requests[0].options.headers['OPEN-SANDBOX-API-KEY']).toBeUndefined()
    expect(requests[0].body).toBeUndefined()
    requests[0].reply(204,undefined);await expect(removed).resolves.toBeUndefined()
  })
  it('keeps a nonforce engine conflict unknown without a retry or raw error',async()=>{
    const removed=client().removeStoppedContainer('a'.repeat(64))
    requests[0].reply(409,{message:'private runtime still active'})
    await expect(removed).rejects.toThrow('OUTCOME_UNKNOWN');expect(requests).toHaveLength(1)
  })
  it('does not treat a remove 404 as success before original intent verification',async()=>{
    const removed=client().removeStoppedContainer('a'.repeat(64))
    requests[0].reply(404,{message:'private missing object'})
    await expect(removed).rejects.toThrow('OUTCOME_UNKNOWN');expect(requests).toHaveLength(1)
  })
  it('rejects container names, short IDs and query/flag injection before any engine mutation',async()=>{
    const connection=client()
    for(const value of ['name','a'.repeat(12),'A'.repeat(64),'../root','a'.repeat(64)+'?force=true']){
      await expect(connection.removeStoppedContainer(value)).rejects.toThrow('INVALID_REQUEST')
    }
    expect(requests).toHaveLength(0)
  })
  it('checks the fixed authenticated management route and requires an actual list response',async()=>{
    const connection=client(),ready=connection.verifyManagement()
    expect(requests[0].options).toMatchObject({hostname:'127.0.0.1',port:17680,path:'/sandboxes?page=1&pageSize=1',
      method:'GET',headers:{'OPEN-SANDBOX-API-KEY':config.apiKey}})
    requests[0].reply(200,{items:[],pagination:{page:1,pageSize:1,totalItems:0,totalPages:0,hasNextPage:false}})
    await expect(ready).resolves.toBeUndefined()
    const denied=connection.verifyManagement();requests[1].reply(401,{status:'healthy'})
    await expect(denied).rejects.toThrow('SERVICE_UNAVAILABLE')
    const wrongRoute=connection.verifyManagement();requests[2].reply(200,{status:'healthy'})
    await expect(wrongRoute).rejects.toThrow('SERVICE_UNAVAILABLE')
  })
  it('keeps the root API key on the platform request and returns only the environment ID',async()=>{
    const connection=client(),created=connection.createSandbox({image:{uri:'sha256:'+'1'.repeat(64)}})
    expect(requests[0].options).toMatchObject({hostname:'127.0.0.1',port:17680,path:'/sandboxes',method:'POST',headers:{'OPEN-SANDBOX-API-KEY':config.apiKey}})
    expect(requests[0].options.socketPath).toBeUndefined()
    requests[0].reply(200,{id,otherSecret:'not-returned'})
    await expect(created).resolves.toBe(id)
  })
  it('uses only the dedicated Unix socket for bounded owner-filtered engine observations, without the API key',async()=>{
    const connection=client(),inspected=connection.containers(id)
    expect(requests[0].options.socketPath).toBe(config.engineSocket)
    expect(requests[0].options.headers['OPEN-SANDBOX-API-KEY']).toBeUndefined()
    expect(requests[0].options.path).toContain(encodeURIComponent(JSON.stringify({label:['crabot.domain_id='+id]})))
    requests[0].reply(200,[]);await expect(inspected).resolves.toEqual([])
    const failed=connection.containers(id);requests[1].reply(500,[])
    await expect(failed).rejects.toThrow('SERVICE_UNAVAILABLE')
  })
  it('does not interpret DELETE 404 or a missing inventory record as domain-exit evidence',async()=>{
    const connection=client(),deleted=connection.deleteSandbox(id)
    requests[0].reply(404,{error:'missing'});await expect(deleted).resolves.toBeUndefined()
    const inspected=connection.container('a'.repeat(64));requests[1].reply(404,{error:'missing'})
    await expect(inspected).resolves.toBeNull()
  })
  it('finds both possible original objects by sandbox identity on the dedicated engine before deletion',async()=>{
    const connection=client({maxRequests:1}),checking=connection.sandboxContainers(id)
    expect(requests[0].options).toMatchObject({socketPath:config.engineSocket,method:'GET'})
    expect(requests[0].options.path).toContain(encodeURIComponent(JSON.stringify({label:['opensandbox.io/id='+id]})))
    const work={Id:'a'.repeat(64)},auxiliary={Id:'b'.repeat(64)}
    requests[0].reply(200,[work])
    await new Promise<void>(resolve=>setImmediate(resolve))
    expect(requests[1].options).toMatchObject({socketPath:config.engineSocket,method:'GET'})
    expect(requests[1].options.path).toContain(encodeURIComponent(JSON.stringify({label:['opensandbox.io/egress-sidecar-for='+id]})))
    requests[1].reply(200,[auxiliary])
    await expect(checking).resolves.toEqual([work,auxiliary])
  })
  it('refuses endpoint substitution and extra credentials outside the private loopback transport',async()=>{
    const connection=client()
    for(const endpoint of ['169.254.169.254:80','127.0.0.1:12/arbitrary','user:pass@127.0.0.1:12','example.com:12']) {
      const pending=connection.endpoint(id,44772);requests[requests.length-1].reply(200,{endpoint})
      await expect(pending).rejects.toThrow('SERVICE_UNAVAILABLE')
    }
    const pending=connection.endpoint(id,44772);requests[requests.length-1].reply(200,{endpoint:'127.0.0.1:41234',headers:{'X-EXECD-ACCESS-TOKEN':'private'}})
    await expect(pending).resolves.toEqual({address:'http://127.0.0.1:41234',headers:{'X-EXECD-ACCESS-TOKEN':'private'}})
  })
  it('starts a pipe on the verified loopback endpoint without forwarding the platform API key',async()=>{
    const connection=new ExecutionExecdClient({address:'http://127.0.0.1:41234',headers:{'X-EXECD-ACCESS-TOKEN':'execd-private'}},config),pending=connection.startPipe('/workspace','fixed bootstrap')
    expect(requests[0].options).toMatchObject({port:41234,path:'/pty',method:'POST',headers:{'X-EXECD-ACCESS-TOKEN':'execd-private'}})
    expect(requests[0].options.headers['OPEN-SANDBOX-API-KEY']).toBeUndefined()
    requests[0].reply(201,{session_id:id});await expect(pending).resolves.toBe(id)
    expect(()=>new ExecutionExecdClient({address:'http://127.0.0.1:41234',headers:{'OPEN-SANDBOX-API-KEY':'leak'}},config)).toThrow('SERVICE_UNAVAILABLE')
    connection.close()
    expect(requests).toHaveLength(1)
  })
  it('rejects path injection and unbounded body/config before any request',async()=>{
    const connection=client()
    await expect(connection.deleteSandbox('../other')).rejects.toThrow('INVALID_REQUEST')
    await expect(connection.createSandbox({raw:'x'.repeat(65536)})).rejects.toThrow('INVALID_REQUEST')
    expect(requests).toHaveLength(0)
    expect(()=>client({timeoutMs:Infinity})).toThrow('Invalid fixed platform')
    expect(()=>client({timeoutMs:2147483648})).toThrow('Invalid fixed platform')
    expect(()=>client({apiKey:'key\nheader'})).toThrow('Invalid fixed platform')
  })
  it('bounds concurrent requests and reports timeout unknown for creation without retry',async()=>{
    vi.useFakeTimers();const connection=client({maxRequests:1}),created=connection.createSandbox({})
    const rejected=expect(created).rejects.toThrow('OUTCOME_UNKNOWN')
    await expect(connection.inspectSandbox(id)).rejects.toThrow('CAPACITY_WAIT')
    await vi.advanceTimersByTimeAsync(51);await rejected
    expect(requests).toHaveLength(1);expect(requests[0].destroyed).toBe(true)
  })
  it('rejects oversized/truncated bodies and sanitizes raw failures',async()=>{
    const connection=client({maxResponseBytes:64}),inspection=connection.inspectSandbox(id)
    requests[0].reply(200,{payload:'x'.repeat(65)})
    await expect(inspection).rejects.toThrow('SERVICE_UNAVAILABLE')
    const creating=connection.createSandbox({}),response=Object.assign(new EventEmitter(),{statusCode:200,headers:{}})
    requests[1].respond(response);response.emit('data',Buffer.from('{"id":'));response.emit('aborted')
    await expect(creating).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(requests).toHaveLength(2)
  })
})
