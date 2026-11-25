import { timingSafeEqual } from 'node:crypto'
import type { Socket } from 'node:net'
import type { ExecutionPipe } from './execution-pipe.js'
import type { ExecutionBridgeResponse } from './execution-bridge-types.js'
import { ExecutionControlWire } from './execution-control-wire.js'
import { parseExecutionBridgeRequest } from './execution-bridge-protocol.js'
import { controlBase64, controlErrorCode, controlUuid, ExecutionControlError } from './execution-control-protocol.js'

type Pipe=Pick<ExecutionPipe,'read'|'write'|'close'>
interface Limits {connections:number;inFlight:number;requestsPerSecond:number;frameBytes:number;pendingBytes:number;authMs:number;requestMs:number}

/** Runs inside one work domain. No host identity/config/environment lifecycle authority. */
export class ExecutionBridgeServer {
  private readonly sockets=new Set<()=>void>()
  private ownerUsed=false
  private closed=false
  private pipe?:Pipe
  private opening?:Promise<void>

  constructor(private readonly domain:string,private readonly token:string,private readonly openPipe:()=>Promise<Pipe>,private readonly limits:Limits) {
    if(!controlUuid(domain)||!/^[a-f0-9]{64}$/.test(token)||![limits.connections,limits.inFlight,limits.requestsPerSecond,limits.frameBytes,limits.pendingBytes,limits.authMs,limits.requestMs]
      .every(value=>Number.isSafeInteger(value)&&value>0)||limits.authMs>2147483647||limits.requestMs>2147483647)throw new Error('Invalid bounded work bridge')
  }

  accept(socket:Socket):void {
    socket.on('error',()=>{})
    if(this.closed||this.sockets.size>=this.limits.connections){socket.destroy();return}
    let open=true,authenticated=false,owner=false,lastId=0,active=0,writing=false,requests=0,rateStart=Date.now()
    const close=()=>wire.close()
    const deadline=setTimeout(close,this.limits.authMs)
    const send=(response:ExecutionBridgeResponse)=>{void wire.send(response).catch(close)}
    const wire=new ExecutionControlWire(socket,this.limits.frameBytes,this.limits.pendingBytes,value=>{
      let request
      try{request=parseExecutionBridgeRequest(value)}catch{close();return}
      if(request.id!==lastId+1){close();return}
      lastId=request.id
      if(Date.now()-rateStart>=1000){requests=0;rateStart=Date.now()}
      if(++requests>this.limits.requestsPerSecond||active>=this.limits.inFlight){close();return}
      if(!authenticated) {
        if(request.method!=='authenticate'||request.domain_id!==this.domain||!timingSafeEqual(Buffer.from(request.token),Buffer.from(this.token))){close();return}
        if(request.mode==='owner'&&this.ownerUsed){send({version:1,id:request.id,ok:false,error:{code:'OUTCOME_UNKNOWN'}});return}
        authenticated=true;owner=request.mode==='owner';clearTimeout(deadline)
        if(owner) {
          this.ownerUsed=true
          this.opening=Promise.resolve().then(()=>this.openPipe()).then(pipe=>{if(this.closed)pipe.close();else this.pipe=pipe})
        }
      }else if(request.method==='authenticate'){close();return}
      active++
      let expired=false
      const timer=setTimeout(()=>{
        expired=true
        if(open)send({version:1,id:request.id,ok:false,error:{code:request.method==='read'?'SERVICE_UNAVAILABLE':'OUTCOME_UNKNOWN'}})
      },this.limits.requestMs)
      const call=async():Promise<Extract<ExecutionBridgeResponse,{ok:true}>['result']>=>{
        if(request.method==='authenticate') {
          if(owner)await this.opening
          if(this.closed||!open||expired)throw new ExecutionControlError('OUTCOME_UNKNOWN')
          return {authenticated:true}
        }
        if(!authenticated||!this.pipe)throw new ExecutionControlError('NOT_READY')
        if(request.method==='read')return this.pipe.read(request.offset,request.max_bytes)
        if(!owner||writing||expired||!open||this.closed)throw new ExecutionControlError('OUTCOME_UNKNOWN')
        writing=true
        try{await this.pipe.write(controlBase64(request.data_base64))}finally{writing=false}
        return {accepted:true}
      }
      void call().then(result=>{if(open&&!expired)send({version:1,id:request.id,ok:true,result})},error=>{
        if(open&&!expired)send({version:1,id:request.id,ok:false,error:{code:error instanceof ExecutionControlError&&controlErrorCode(error.code)?error.code:'SERVICE_UNAVAILABLE'}})
      }).finally(()=>{clearTimeout(timer);active--})
    },()=>{open=false;clearTimeout(deadline);this.sockets.delete(close)})
    this.sockets.add(close)
  }

  close():void {
    if(this.closed)return
    this.closed=true
    for(const close of Array.from(this.sockets))close()
    this.pipe?.close()
  }
}
