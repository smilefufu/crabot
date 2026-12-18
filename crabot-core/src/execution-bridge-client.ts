import { createConnection, type Socket } from 'node:net'
import type { ExecutionControlOutput } from './execution-control-types.js'
import type { ExecutionBridgeRequest, ExecutionBridgeResponse } from './execution-bridge-types.js'
import { ExecutionControlWire } from './execution-control-wire.js'
import { controlErrorCode, ExecutionControlError, validateExecutionOutput } from './execution-control-protocol.js'
import { parseExecutionBridgeRequest } from './execution-bridge-protocol.js'

interface Limits {frameBytes:number;pendingBytes:number;requestMs:number;inFlight:number}
type Command<T>=T extends ExecutionBridgeRequest?Omit<T,'version'|'id'>:never
interface Pending {resolve(result:Extract<ExecutionBridgeResponse,{ok:true}>['result']):void;reject(error:Error):void;timer:NodeJS.Timeout;mutation:boolean}

/** Privileged side parses bounded frames only. The verifier binds its socket peer to the original OS domain. */
export class ExecutionBridgeClient {
  private readonly pending=new Map<number,Pending>()
  private nextId=1
  private closed=false
  private readonly wire:ExecutionControlWire
  private constructor(socket:Socket,private readonly limits:Limits,private readonly unknown:()=>void) {
    this.wire=new ExecutionControlWire(socket,limits.frameBytes,limits.pendingBytes,value=>{
      try {
        if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('response')
        const response=value as ExecutionBridgeResponse,item=this.pending.get(response.id)
        if(response.version!==1||!item)throw new Error('response')
        if(response.ok===true) {
          if(Object.keys(response).sort().join(',')!=='id,ok,result,version'||!response.result||typeof response.result!=='object')throw new Error('response')
          this.pending.delete(response.id);clearTimeout(item.timer);item.resolve(response.result)
        }else {
          if(response.ok!==false||Object.keys(response).sort().join(',')!=='error,id,ok,version'||!response.error
            ||Object.keys(response.error).join(',')!=='code'||!controlErrorCode(response.error.code))throw new Error('response')
          this.pending.delete(response.id);clearTimeout(item.timer);item.reject(new ExecutionControlError(response.error.code))
        }
      }catch{this.fail()}
    },()=>{
      if(this.closed)return
      this.closed=true
      for(const item of this.pending.values()){clearTimeout(item.timer);item.reject(new ExecutionControlError(item.mutation?'OUTCOME_UNKNOWN':'SERVICE_UNAVAILABLE'))}
      this.pending.clear()
      try{this.unknown()}catch{/* The service's durable fault gate remains authoritative. */}
    })
  }

  static async connect(socketPath:string,verifyPeer:(fd:number)=>Promise<void>|void,domain_id:string,token:string,mode:'owner'|'observe',limits:Limits,unknown:()=>void):Promise<ExecutionBridgeClient> {
    if(!socketPath.startsWith('/')||/[\0\r\n]/.test(socketPath)||![limits.frameBytes,limits.pendingBytes,limits.requestMs,limits.inFlight].every(value=>Number.isSafeInteger(value)&&value>0)
      ||limits.requestMs>2147483647)throw new Error('Invalid finite domain connection')
    const socket=createConnection(socketPath);socket.on('error',()=>{})
    let client:ExecutionBridgeClient|undefined
    try {
      await new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>done(true),limits.requestMs)
        const error=()=>done(true),connected=()=>done(false)
        const done=(failure:boolean)=>{clearTimeout(timer);socket.off('connect',connected);socket.off('error',error);if(failure)reject(new ExecutionControlError('SERVICE_UNAVAILABLE'));else resolve()}
        socket.once('connect',connected);socket.once('error',error)
      })
      const fd=(socket as Socket&{_handle?:{fd?:number}})._handle?.fd
      if(!Number.isSafeInteger(fd)||fd!<0)throw new ExecutionControlError('UNAUTHORIZED')
      await verifyPeer(fd!)
      if(socket.destroyed)throw new ExecutionControlError('SERVICE_UNAVAILABLE')
      client=new ExecutionBridgeClient(socket,limits,unknown)
      const result=await client.call({method:'authenticate',domain_id,token,mode})
      if(!('authenticated' in result)||result.authenticated!==true)throw new ExecutionControlError('UNAUTHORIZED')
      return client
    }catch(error){client?.close();socket.destroy();throw error instanceof ExecutionControlError?error:new ExecutionControlError('SERVICE_UNAVAILABLE')}
  }

  async write(bytes:Buffer):Promise<void> {
    const result=await this.call({method:'write',data_base64:bytes.toString('base64')})
    if(!('accepted' in result)||result.accepted!==true){this.fail();throw new ExecutionControlError('OUTCOME_UNKNOWN')}
  }
  async read(offset:number,max_bytes:number):Promise<ExecutionControlOutput> {
    const result=await this.call({method:'read',offset,max_bytes})
    try{return validateExecutionOutput(result,offset,max_bytes)}catch{this.fail();throw new ExecutionControlError('SERVICE_UNAVAILABLE')}
  }
  close():void {
    // Explicit local disposal is not payload exit or resource-return evidence.
    this.wire.close()
  }

  private call(command:Command<ExecutionBridgeRequest>):Promise<Extract<ExecutionBridgeResponse,{ok:true}>['result']> {
    if(this.closed)return Promise.reject(new ExecutionControlError('SERVICE_UNAVAILABLE'))
    if(this.pending.size>=this.limits.inFlight)return Promise.reject(new ExecutionControlError('CAPACITY_WAIT'))
    let request:ExecutionBridgeRequest
    try{request=parseExecutionBridgeRequest({...command,version:1,id:this.nextId})}catch(error){return Promise.reject(error)}
    this.nextId++
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.fail(),this.limits.requestMs)
      this.pending.set(request.id,{resolve,reject,timer,mutation:request.method!=='read'})
      void this.wire.send(request).catch(()=>this.fail())
    })
  }
  private fail():void {this.wire.close()}
}
