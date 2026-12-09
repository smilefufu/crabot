import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { BoundedExecutionHttp } from './bounded-execution-http.js'
import { ExecutionControlError } from './execution-control-protocol.js'

const servers:net.Server[]=[],clients:BoundedExecutionHttp[]=[]
afterEach(async()=>{
  for(const client of clients.splice(0))client.close()
  for(const server of servers.splice(0))if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()))
})
async function listen(server:net.Server):Promise<number> {
  servers.push(server)
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  return(server.address() as AddressInfo).port
}
function client() {
  const value=new BoundedExecutionHttp({timeoutMs:1000,maxResponseBytes:128,maxRequests:1});clients.push(value);return value
}

describe('bounded execution HTTP transport diagnostics',()=>{
  it.each([['GET','SERVICE_UNAVAILABLE'],['POST','OUTCOME_UNKNOWN'],['DELETE','OUTCOME_UNKNOWN']] as const)(
    'retains the %s result contract while identifying a real refused connection',async(method,code)=>{
      const server=net.createServer(),port=await listen(server)
      await new Promise<void>(resolve=>server.close(()=>resolve()))
      const failure=await client().request({port,headers:{'OPEN-SANDBOX-API-KEY':'private-test-key'}},'/sandboxes',method).catch(error=>error)
      expect(failure).toBeInstanceOf(ExecutionControlError)
      expect(failure.code).toBe(code);expect(failure.message).toBe(code)
      expect(Object.getOwnPropertyDescriptor(failure,'cause')).toMatchObject({value:'ECONNREFUSED',enumerable:false})
      expect(JSON.stringify(failure)).not.toMatch(/ECONNREFUSED|private-test-key|127\.0\.0\.1/)
    })
  it('keeps a malformed response unknown without inventing a refused connection',async()=>{
    const port=await listen(http.createServer((_request,response)=>{response.writeHead(200);response.end('private invalid JSON')}))
    const failure=await client().request({port,headers:{}},'/sandboxes','DELETE').catch(error=>error)
    expect(failure).toBeInstanceOf(ExecutionControlError);expect(failure.code).toBe('OUTCOME_UNKNOWN')
    expect(Object.getOwnPropertyDescriptor(failure,'cause')).toBeUndefined()
    expect(failure.message).not.toContain('private invalid JSON')
  })
})
