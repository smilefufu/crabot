import WebSocket from 'ws'
import type { RawData } from 'ws'
import { parseExecutionLoopbackEndpoint, type ExecutionLoopbackEndpoint } from './execution-loopback-endpoint.js'
import type { ExecutionControlOutput } from './execution-control-types.js'
import { ExecutionControlError, controlInteger } from './execution-control-protocol.js'

interface PipeLimits { frameBytes:number;bufferBytes:number;pendingBytes:number;openMs:number;writeMs:number }

/** Buffers have a finite pool inside their running domain; disposing them does not release OS work. */
export class ExecutionPipeBudget {
  private used=0
  private readonly owners=new Map<string,number>()
  constructor(private readonly total:number,private readonly perInstance:number) {
    if(![total,perInstance].every(value=>Number.isSafeInteger(value)&&value>0))throw new Error('Finite pipe budget required')
  }
  reserve(instance:string,bytes:number):()=>void {
    if(!Number.isSafeInteger(bytes)||bytes<1||bytes>this.total-this.used||bytes>this.perInstance-(this.owners.get(instance)??0))throw new ExecutionControlError('CAPACITY_WAIT')
    this.used+=bytes;this.owners.set(instance,(this.owners.get(instance)??0)+bytes)
    let released=false
    return ()=>{if(released)return;released=true;this.used-=bytes;const remaining=this.owners.get(instance)!-bytes;if(remaining)this.owners.set(instance,remaining);else this.owners.delete(instance)}
  }
}

/** One fresh pipe holder, no reconnect/takeover/replay. All data stays outside ordinary logs. */
export class ExecutionPipe {
  private readonly outputBuffer:PipeOutputBuffer
  private pendingBytes=0
  private exitCode:number|null=null
  private failed=false
  private disposed=false
  private connected=false
  private paused=false
  private readonly writes=new Set<()=>void>()

  private constructor(private readonly socket:WebSocket,private readonly session:string,private readonly limits:PipeLimits,
    private readonly release:()=>void,private readonly unknown:()=>void) {this.outputBuffer=new PipeOutputBuffer(limits.bufferBytes)}

  static async open(endpoint:ExecutionLoopbackEndpoint,session:string,instance:string,budget:ExecutionPipeBudget,limits:PipeLimits,unknown:()=>void):Promise<ExecutionPipe> {
    if(![limits.frameBytes,limits.bufferBytes,limits.pendingBytes,limits.openMs,limits.writeMs].every(value=>Number.isSafeInteger(value)&&value>0)
      ||limits.frameBytes>65536||limits.bufferBytes<3*(limits.frameBytes+4)||limits.openMs>2147483647||limits.writeMs>2147483647
      ||!/^[A-Za-z0-9_-]{1,128}$/.test(session))throw new Error('Invalid finite pipe profile')
    const checked=parseExecutionLoopbackEndpoint(endpoint)
    const release=budget.reserve(instance,limits.bufferBytes+limits.pendingBytes+2*limits.frameBytes+65536)
    let socket:WebSocket
    try {socket=new WebSocket('ws://127.0.0.1:'+checked.port+'/pty/'+session+'/ws?pty=0',{headers:checked.headers,perMessageDeflate:false,maxPayload:limits.frameBytes,
      followRedirects:false,handshakeTimeout:limits.openMs,maxHeaderSize:8192})}catch{release();throw new ExecutionControlError('SERVICE_UNAVAILABLE')}
    const pipe=new ExecutionPipe(socket,session,limits,release,unknown)
    return new Promise<ExecutionPipe>((resolve,reject)=>{
      const deadline=setTimeout(()=>pipe.fail(),limits.openMs)
      const failed=()=>{clearTimeout(deadline);reject(new ExecutionControlError('SERVICE_UNAVAILABLE'))}
      socket.on('error',()=>{pipe.fail();if(!pipe.connected)failed()})
      socket.on('close',()=>{
        if(!pipe.disposed&&pipe.exitCode===null)pipe.fail()
        if(!pipe.connected)failed()
      })
      socket.on('message',(data:RawData,binary:boolean)=>{
        try {
          if(Array.isArray(data)&&data.reduce((total,part)=>total+part.length,0)>limits.frameBytes)throw new Error('frame bound')
          const bytes=Array.isArray(data)?Buffer.concat(data):Buffer.isBuffer(data)?data:Buffer.from(data)
          if(!bytes.length||bytes.length>limits.frameBytes)throw new Error('frame')
          if(binary){pipe.output(bytes);return}
          if(bytes.length>4096)throw new Error('control frame')
          const frame=JSON.parse(bytes.toString('utf8'))
          if(frame.type==='connected'&&!pipe.connected&&frame.session_id===session&&frame.mode==='pipe'&&frame.role==='holder') {
            pipe.connected=true;clearTimeout(deadline);resolve(pipe)
          }else if(frame.type==='exit'&&pipe.connected&&controlInteger(frame.exit_code,-1)&&frame.exit_code<=2147483647)pipe.exitCode=frame.exit_code
          else if(frame.type!=='pong')throw new Error('unexpected control frame')
        }catch{pipe.fail();if(!pipe.connected)failed()}
      })
    }).catch(error=>{pipe.close();throw error})
  }

  write(bytes:Buffer):Promise<void> {
    if(this.failed||this.disposed||!this.connected||this.exitCode!==null||this.socket.readyState!==WebSocket.OPEN)return Promise.reject(new ExecutionControlError('OUTCOME_UNKNOWN'))
    if(bytes.length>32768||bytes.length+1>this.limits.pendingBytes-this.pendingBytes)return Promise.reject(new ExecutionControlError('CAPACITY_WAIT'))
    const packet=Buffer.allocUnsafe(bytes.length+1);packet[0]=0;bytes.copy(packet,1)
    this.pendingBytes+=packet.length
    return new Promise((resolve,reject)=>{
      const finish=(failure:boolean)=>{
        if(!this.writes.delete(cancel))return
        clearTimeout(deadline);this.pendingBytes-=packet.length
        if(failure)reject(new ExecutionControlError('OUTCOME_UNKNOWN'));else resolve()
      }
      const cancel=()=>finish(true)
      const deadline=setTimeout(()=>{this.fail();finish(true)},this.limits.writeMs)
      this.writes.add(cancel)
      try {this.socket.send(packet,{binary:true},error=>{if(error)this.fail();finish(!!error)})}catch{this.fail();finish(true)}
    })
  }

  read(offset:number,maximum:number):ExecutionControlOutput {
    if(this.disposed)throw new ExecutionControlError('OUTCOME_UNKNOWN')
    const output=this.outputBuffer.read(offset,maximum)
    if(this.paused&&this.outputBuffer.size<this.limits.bufferBytes-2*(this.limits.frameBytes+4)){this.paused=false;this.socket.resume()}
    if(this.failed&&!output.chunks.length)throw new ExecutionControlError('OUTCOME_UNKNOWN')
    return {...output,eof:!this.failed&&this.exitCode!==null&&output.next_offset===this.outputBuffer.end,exit_code:this.failed?null:this.exitCode}
  }

  /** Disposes local bytes only. The owner separately verifies/deletes the original OS domain. */
  close():void {
    if(this.disposed)return
    this.disposed=true
    for(const cancel of Array.from(this.writes))cancel()
    this.outputBuffer.close();this.socket.terminate();this.release()
  }

  private output(bytes:Buffer):void {
    if(!this.connected||this.failed||this.exitCode!==null||![1,2].includes(bytes[0])||bytes.length<2)throw new Error('pipe output boundary')
    this.outputBuffer.append(bytes[0],bytes.subarray(1))
    if(this.outputBuffer.size>=this.limits.bufferBytes-2*(this.limits.frameBytes+4)){this.paused=true;this.socket.pause()}
  }

  private fail():void {
    if(this.failed||this.disposed)return
    this.failed=true
    for(const cancel of Array.from(this.writes))cancel()
    try{this.unknown()}catch{/* The owner records the fault; never emit raw callback errors. */}
    this.socket.terminate()
  }
}

/** Fixed byte ring includes headers, so tiny alternating frames cannot grow an object list. */
class PipeOutputBuffer {
  private buffer:Buffer
  private head=0
  private encoded=0
  private base=0
  private total=0
  constructor(private readonly capacity:number){this.buffer=Buffer.allocUnsafe(capacity)}
  get size():number{return this.encoded}
  get end():number{return this.total}

  append(stream:number,bytes:Buffer):void {
    if(bytes.length+5>this.capacity-this.encoded||!Number.isSafeInteger(this.total+bytes.length))throw new Error('Pipe output capacity exhausted')
    let position=(this.head+this.encoded)%this.capacity
    this.buffer[position]=stream
    for(let index=0;index<4;index++)this.buffer[(position+1+index)%this.capacity]=(bytes.length>>>(24-8*index))&255
    position=(position+5)%this.capacity
    this.copyIn(position,bytes)
    this.encoded+=bytes.length+5;this.total+=bytes.length
  }

  read(offset:number,maximum:number):Pick<ExecutionControlOutput,'chunks'|'next_offset'> {
    if(!controlInteger(offset)||!controlInteger(maximum,1)||maximum>32768||offset<this.base||offset>this.total)throw new ExecutionControlError('OUTCOME_UNKNOWN')
    while(this.base<offset) {
      const length=this.lengthAt(this.head),skip=Math.min(length,offset-this.base)
      if(skip===length){this.head=(this.head+5+length)%this.capacity;this.encoded-=5+length}
      else {
        const stream=this.buffer[this.head]
        this.head=(this.head+skip)%this.capacity;this.encoded-=skip
        this.buffer[this.head]=stream
        for(let index=0;index<4;index++)this.buffer[(this.head+1+index)%this.capacity]=((length-skip)>>>(24-8*index))&255
      }
      this.base+=skip
    }
    const result=Buffer.allocUnsafe(maximum),runs:Array<{start:number;length:number;stream:'stdout'|'stderr'}>=[]
    let pointer=this.head,remaining=this.encoded,written=0
    while(remaining&&written<maximum) {
      const stream=this.buffer[pointer]===1?'stdout':'stderr',last=runs[runs.length-1]
      if(last?.stream!==stream){if(runs.length===128)break;runs.push({start:written,length:0,stream})}
      const length=this.lengthAt(pointer),count=Math.min(length,maximum-written)
      this.copyOut((pointer+5)%this.capacity,result,written,count)
      runs[runs.length-1].length+=count;written+=count
      pointer=(pointer+5+length)%this.capacity;remaining-=5+length
    }
    return {chunks:runs.map(run=>({offset:offset+run.start,stream:run.stream,data_base64:result.subarray(run.start,run.start+run.length).toString('base64')})),next_offset:offset+written}
  }
  close():void {this.buffer=Buffer.alloc(0);this.encoded=0}
  private lengthAt(position:number):number {
    let result=0
    for(let index=0;index<4;index++)result=result*256+this.buffer[(position+1+index)%this.capacity]
    return result
  }
  private copyIn(position:number,bytes:Buffer):void {
    const count=Math.min(bytes.length,this.capacity-position)
    bytes.copy(this.buffer,position,0,count);if(count<bytes.length)bytes.copy(this.buffer,0,count)
  }
  private copyOut(position:number,target:Buffer,offset:number,length:number):void {
    const count=Math.min(length,this.capacity-position)
    this.buffer.copy(target,offset,position,position+count);if(count<length)this.buffer.copy(target,offset+count,0,length-count)
  }
}
