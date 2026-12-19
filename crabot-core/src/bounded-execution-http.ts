import http from 'node:http'
import type { ClientRequest } from 'node:http'
import { ExecutionControlError } from './execution-control-protocol.js'

export interface ExecutionHttpLimits {timeoutMs:number;maxResponseBytes:number;maxRequests:number}
interface Target {port?:number;socketPath?:string;headers:Record<string,string>}

/** Transport only. Callers own fixed routes, target authority and lifecycle decisions. */
export class BoundedExecutionHttp {
  private readonly pending=new Set<ClientRequest>()
  private closed=false
  constructor(private readonly limits:ExecutionHttpLimits) {
    if(![limits.timeoutMs,limits.maxResponseBytes,limits.maxRequests].every(value=>Number.isSafeInteger(value)&&value>0)
      ||limits.timeoutMs>2147483647||limits.maxResponseBytes>4*1024*1024)throw new Error('Invalid finite HTTP limits')
  }

  request(target:Target,path:string,method:'GET'|'POST'|'DELETE',body?:object):Promise<{status:number;value:unknown}> {
    if(this.closed)return Promise.reject(new ExecutionControlError('SERVICE_UNAVAILABLE'))
    if(this.pending.size>=this.limits.maxRequests)return Promise.reject(new ExecutionControlError('CAPACITY_WAIT'))
    let bytes:Buffer|undefined
    try{bytes=body===undefined?undefined:Buffer.from(JSON.stringify(body))}catch{return Promise.reject(new ExecutionControlError('INVALID_REQUEST'))}
    if(bytes&&bytes.length>65536)return Promise.reject(new ExecutionControlError('INVALID_REQUEST'))
    if(!path.startsWith('/')||/[\0\r\n]/.test(path))return Promise.reject(new ExecutionControlError('INVALID_REQUEST'))
    return new Promise((resolve,reject)=>{
      let settled=false
      const finish=(failed:boolean,result?:{status:number;value:unknown},cause?:'ECONNREFUSED')=>{
        if(settled)return
        settled=true;clearTimeout(deadline);this.pending.delete(request)
        if(failed) {
          const error=new ExecutionControlError(method==='GET'?'SERVICE_UNAVAILABLE':'OUTCOME_UNKNOWN')
          if(cause)Object.defineProperty(error,'cause',{value:cause})
          reject(error)
        } else resolve(result!)
      }
      const headers:Record<string,string>={Accept:'application/json',...target.headers}
      if(bytes){headers['Content-Type']='application/json';headers['Content-Length']=String(bytes.length)}
      const request=http.request({...(target.socketPath?{socketPath:target.socketPath}:{hostname:'127.0.0.1',port:target.port}),method,path,headers,agent:false,maxHeaderSize:8192},response=>{
        const declared=Number(response.headers['content-length'])
        if(Number.isFinite(declared)&&declared>this.limits.maxResponseBytes){request.destroy();return}
        // A fixed backing buffer also bounds the overhead of one-byte HTTP chunks.
        const output=Buffer.allocUnsafe(this.limits.maxResponseBytes)
        let length=0
        response.on('data',(chunk:Buffer)=>{
          if(chunk.length>output.length-length){request.destroy();return}
          chunk.copy(output,length);length+=chunk.length
        })
        response.once('error',()=>finish(true));response.once('aborted',()=>finish(true))
        response.once('end',()=>{
          try{finish(false,{status:response.statusCode??0,value:length?JSON.parse(output.subarray(0,length).toString('utf8')):null})}catch{finish(true)}
        })
      })
      const deadline=setTimeout(()=>request.destroy(),this.limits.timeoutMs)
      this.pending.add(request)
      request.once('error',(error:NodeJS.ErrnoException)=>finish(true,undefined,error.code==='ECONNREFUSED'?'ECONNREFUSED':undefined))
      request.once('close',()=>{if(!settled)finish(true)})
      request.end(bytes)
    })
  }

  close():void {this.closed=true;for(const request of this.pending)request.destroy()}
}
