import { BoundedExecutionHttp } from './bounded-execution-http.js'
import { parseExecutionLoopbackEndpoint, type ExecutionLoopbackEndpoint } from './execution-loopback-endpoint.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'

interface PlatformConnection {
  port: number
  apiKey: string
  engineSocket: string
  timeoutMs: number
  maxResponseBytes: number
  maxRequests: number
}

/** Private to the root factory. Fixed upstream routes only; no URL or Docker proxy API. */
export class ExecutionOpenSandboxClient {
  private readonly http:BoundedExecutionHttp

  constructor(private readonly connection:PlatformConnection) {
    if(!Number.isSafeInteger(connection.port)||connection.port<1||connection.port>65535
      ||!['timeoutMs','maxResponseBytes','maxRequests'].every(key=>Number.isSafeInteger(connection[key as keyof PlatformConnection])&&(connection[key as keyof PlatformConnection] as number)>0)
      ||connection.timeoutMs>2147483647||connection.maxResponseBytes>4*1024*1024||!/^[A-Za-z0-9_-]{32,256}$/.test(connection.apiKey)
      ||!connection.engineSocket.startsWith('/')||/[\0\r\n]/.test(connection.engineSocket))throw new Error('Invalid fixed platform connection')
    this.http=new BoundedExecutionHttp(connection)
  }

  async verifyManagement():Promise<void> {
    const value=await this.api('/sandboxes?page=1&pageSize=1','GET') as {items?:unknown;pagination?:{page?:unknown;pageSize?:unknown}}|null
    if(!Array.isArray(value?.items)||value.items.length>1||value.pagination?.page!==1||value.pagination.pageSize!==1)
      throw new ExecutionControlError('SERVICE_UNAVAILABLE')
  }

  async createSandbox(request:object):Promise<string> {
    const result=await this.api('/sandboxes','POST',request)
    if(!result||typeof result!=='object'||!controlUuid((result as {id?:unknown}).id))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    return (result as {id:string}).id
  }

  async deleteSandbox(id:string):Promise<void> {await this.api('/sandboxes/'+this.uuid(id),'DELETE',undefined,true)}

  async inspectSandbox(id:string):Promise<unknown> {return this.api('/sandboxes/'+this.uuid(id),'GET',undefined,true)}

  async endpoint(id:string,port:44772|8080):Promise<ExecutionLoopbackEndpoint> {
    if(port!==44772&&port!==8080)throw new ExecutionControlError('INVALID_REQUEST')
    const value=await this.api('/sandboxes/'+this.uuid(id)+'/endpoints/'+port,'GET') as {endpoint?:unknown;headers?:unknown}|null
    if(!value||typeof value.endpoint!=='string')throw new ExecutionControlError('SERVICE_UNAVAILABLE')
    const endpoint={address:'http://'+value.endpoint,headers:(value.headers??{}) as Record<string,string>}
    const checked=parseExecutionLoopbackEndpoint(endpoint)
    return {address:'http://127.0.0.1:'+checked.port,headers:checked.headers}
  }

  async containers(domain_id:string):Promise<unknown[]> {
    return this.containersWithLabel('crabot.domain_id='+this.uuid(domain_id))
  }

  async sandboxContainers(sandbox_id:string):Promise<unknown[]> {
    const id=this.uuid(sandbox_id)
    const work=await this.containersWithLabel('opensandbox.io/id='+id)
    const auxiliary=await this.containersWithLabel('opensandbox.io/egress-sidecar-for='+id)
    return [...work,...auxiliary]
  }

  private async containersWithLabel(label:string):Promise<unknown[]> {
    const filters=encodeURIComponent(JSON.stringify({label:[label]}))
    const response=await this.exchange(true,'/containers/json?all=true&filters='+filters,'GET')
    this.success(response.status,false)
    const value=response.value
    if(!Array.isArray(value)||value.length>4096)throw new ExecutionControlError('SERVICE_UNAVAILABLE')
    return value
  }

  async container(id:string):Promise<unknown|null> {
    if(!/^[a-f0-9]{64}$/.test(id))throw new ExecutionControlError('INVALID_REQUEST')
    const response=await this.exchange(true,'/containers/'+id+'/json','GET')
    if(response.status===404)return null
    this.success(response.status,false);return response.value
  }

  async removeStoppedContainer(id:string):Promise<void> {
    if(!/^[a-f0-9]{64}$/.test(id))throw new ExecutionControlError('INVALID_REQUEST')
    const response=await this.exchange(true,'/containers/'+id+'?force=false&v=false&link=false','DELETE')
    if(response.status!==204)throw new ExecutionControlError('OUTCOME_UNKNOWN')
  }

  async engineInfo():Promise<unknown> {
    const response=await this.exchange(true,'/info','GET')
    this.success(response.status,false);return response.value
  }

  close():void {this.http.close()}

  private uuid(value:string):string {if(!controlUuid(value))throw new ExecutionControlError('INVALID_REQUEST');return value}
  private async api(path:string,method:'GET'|'POST'|'DELETE',body?:object,allowMissing=false):Promise<unknown> {
    const result=await this.exchange(false,path,method,body)
    if(allowMissing&&result.status===404)return null
    this.success(result.status,method!=='GET');return result.value
  }
  private success(status:number,mutation:boolean):void {
    if(status<200||status>=300)throw new ExecutionControlError(mutation?'OUTCOME_UNKNOWN':'SERVICE_UNAVAILABLE')
  }

  private exchange(engine:boolean,path:string,method:'GET'|'POST'|'DELETE',body?:object) {
    const headers:Record<string,string>=engine?{}:{'OPEN-SANDBOX-API-KEY':this.connection.apiKey}
    const target=engine?{socketPath:this.connection.engineSocket,headers}:{port:this.connection.port,headers}
    return this.http.request(target,path,method,body)
  }
}
