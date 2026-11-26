import path from 'node:path'
import { createConnection, type Socket } from 'node:net'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { ExecutionControlWire } from './execution-control-wire.js'
import { readExecutionControlDescriptor } from './execution-control-listener.js'
import { controlErrorCode, ExecutionControlError, parseExecutionControlRequest } from './execution-control-protocol.js'
import type { ExecutionControlErrorCode, ExecutionControlRequest, ExecutionControlResult, ExecutionControlRequestBase } from './execution-control-types.js'

type Command<T> = T extends ExecutionControlRequestBase ? Omit<T,'version'|'id'|'generation'> : never
interface Pending<Result> { mutation:boolean; resolve(result:Result):void; reject(error:Error):void; timer:NodeJS.Timeout }
interface ClientLimits { inFlight:number; frameBytes:number; pendingBytes:number; requestMs:number }
type PeerCredentials=Pick<WorkerProcessIdentity,'owner'|'pid'|'started'>
const same=(expected:WorkerProcessIdentity,actual:PeerCredentials|null)=>!!actual && actual.owner===expected.owner && actual.pid===expected.pid
  && actual.started===expected.started

/** Authenticates root before sending any business bytes. No reconnect/retry or backend key. */
export function connectExecutionControl(directory:string,inspectPeer:(fd:number)=>PeerCredentials|null,limits:ClientLimits) {
  return connectExecutionChannel<ExecutionControlRequest,ExecutionControlResult>(directory,inspectPeer,limits,parseExecutionControlRequest,
    request=>['create_domain','stop_domain','write_input'].includes(request.method))
}

/** Neutral root-authenticated transport. Each caller supplies its own strict protocol and mutation semantics. */
export async function connectExecutionChannel<Request extends ExecutionControlRequestBase,Result extends object|null>(
  directory:string,inspectPeer:(fd:number)=>PeerCredentials|null,limits:ClientLimits,parse:(value:unknown)=>Request,isMutation:(request:Request)=>boolean) {
  if(([limits.inFlight,limits.frameBytes,limits.pendingBytes,limits.requestMs]).some(value=>!Number.isSafeInteger(value)||value<1)
    || limits.frameBytes>1024*1024 || limits.pendingBytes<limits.frameBytes+4)throw new Error('Finite execution client limits required')
  const descriptor=readExecutionControlDescriptor(directory)
  const socket=createConnection(path.join(directory,descriptor.socket_name))
  socket.on('error',()=>{})
  try {
    await new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>finish(new ExecutionControlError('SERVICE_UNAVAILABLE')),limits.requestMs)
      const error=()=>finish(new ExecutionControlError('SERVICE_UNAVAILABLE'))
      const ready=()=>finish()
      const finish=(failure?:Error)=>{
        clearTimeout(timer);socket.off('error',error);socket.off('connect',ready)
        if(failure)reject(failure);else resolve()
      }
      socket.once('error',error);socket.once('connect',ready)
    })
    const current=()=>{
      const fd=(socket as Socket&{_handle?:{fd?:number}})._handle?.fd
      const latest=readExecutionControlDescriptor(directory)
      return Number.isSafeInteger(fd) && fd!>=0 && latest.generation===descriptor.generation
        && same(descriptor.server,latest.server) && same(descriptor.server,inspectPeer(fd!))
    }
    if(!current())throw new ExecutionControlError('UNAUTHORIZED')
    let closed=false,nextId=1
    const pending=new Map<number,Pending<Result>>()
    const close=()=>wire.close()
    const wire=new ExecutionControlWire(socket,limits.frameBytes,limits.pendingBytes,value=>{
      try {
        if(!current() || !value || typeof value!=='object' || Array.isArray(value))throw new Error('response')
        const response=value as Record<string,unknown>,item=pending.get(response.id as number)
        if(response.version!==1 || !item || typeof response.ok!=='boolean')throw new Error('response')
        const keys=Object.keys(response).sort().join(',')
        if(response.ok) {
          if(keys!=='id,ok,result,version' || response.result!==null && typeof response.result!=='object')throw new Error('response')
          pending.delete(response.id as number);clearTimeout(item.timer);item.resolve(response.result as Result)
        }else{
          const error=response.error as {code:ExecutionControlErrorCode}|undefined
          if(keys!=='error,id,ok,version' || !error || Object.keys(error).join(',')!=='code' || !controlErrorCode(error.code))throw new Error('response')
          pending.delete(response.id as number);clearTimeout(item.timer);item.reject(new ExecutionControlError(error.code))
        }
      }catch{close()}
    },()=>{
      if(closed)return
      closed=true
      for(const item of pending.values()){
        clearTimeout(item.timer);item.reject(new ExecutionControlError(item.mutation?'OUTCOME_UNKNOWN':'SERVICE_UNAVAILABLE'))
      }
      pending.clear()
    })
    return {close,call:(command:Command<Request>):Promise<Result>=>{
      if(closed)return Promise.reject(new ExecutionControlError('SERVICE_UNAVAILABLE'))
      try {if(!current()){close();throw new ExecutionControlError('STALE_INSTANCE')}}catch{close();return Promise.reject(new ExecutionControlError('STALE_INSTANCE'))}
      if(pending.size>=limits.inFlight)return Promise.reject(new ExecutionControlError('CAPACITY_WAIT'))
      let request:Request
      try{request=parse({...command,version:1,id:nextId,generation:descriptor.generation})}catch(error){return Promise.reject(error)}
      nextId++
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(close,limits.requestMs)
        pending.set(request.id,{mutation:isMutation(request),resolve,reject,timer})
        void wire.send(request).catch(close)
      })
    }}
  }catch{socket.destroy();throw new ExecutionControlError('SERVICE_UNAVAILABLE')}
}
