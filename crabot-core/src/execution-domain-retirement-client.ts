import { isExecutionControlStatus } from './execution-control-status.js'
import { isDeepStrictEqual } from 'node:util'
import type { ExecutionControlClient } from './execution-control-client.js'
import type { ExecutionControlDomain } from './execution-control-types.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'
import { controlId, controlUuid, ExecutionControlError } from './execution-control-protocol.js'

/** Core-lifetime metadata only. Never reconnects or replays a business request, and has no idle timer. */
export class ExecutionDomainRetirementClient {
  private readonly pending=new Map<string,ExecutionControlDomain>()
  private busy=false
  private overflow=false
  private reportedFull=false
  private readonly owner:ExecutionResourceOwner

  constructor(owner:ExecutionResourceOwner,private readonly capacity:number,private readonly open:()=>Promise<ExecutionControlClient>,
    private readonly personal=false) {
    if(!owner||Object.keys(owner).sort().join(',')!=='instance_id,runtime_id'
      ||![owner.instance_id,owner.runtime_id].every(id=>/^[a-f0-9]{64}$/.test(id))
      ||!Number.isSafeInteger(capacity)||capacity<2||capacity>128||capacity%2)throw new ExecutionControlError('NOT_READY')
    this.owner={...owner}
  }

  connect=async():Promise<ExecutionControlClient>=>{
    const client=await this.open()
    await this.flush(client,Date.now()+1000)
    return {close:()=>client.close(),call:command=>{
      if (command.method === 'create_domain' && (this.overflow || this.pending.size >= this.capacity)) {
        if (this.personal && !this.reportedFull) {
          this.reportedFull=true
          try { console.warn('[crabot-execution] 待确认的停止记录已满，暂停新工作。请核对 crabot-execution.service 日志，修复后重试原实例的正常停止。') } catch {}
        }
        return Promise.reject(new ExecutionControlError('CAPACITY_WAIT'))
      }
      return client.call(command)
    },consumeStopped:async(domain,deadline)=>{
      this.remember(domain)
      await this.flush(client,Math.min(deadline,Date.now()+1000))
    }}
  }

  private remember(domain:ExecutionControlDomain):void {
    if(!controlUuid(domain.domain_id)||!controlId(domain.execution_id)||domain.state!=='stopped'
      ||domain.stop_requested!==true||domain.prior_runtime!==false)throw new ExecutionControlError('NOT_READY')
    const original=this.pending.get(domain.domain_id)
    if(original) {
      if(!isDeepStrictEqual(original,domain))throw new ExecutionControlError('NOT_READY')
      return
    }
    if(this.pending.size>=this.capacity){this.overflow=true;throw new ExecutionControlError('CAPACITY_WAIT')}
    this.pending.set(domain.domain_id,{...domain})
  }

  private async flush(client:ExecutionControlClient,deadline:number):Promise<void> {
    if(this.busy||!this.pending.size||!Number.isFinite(deadline)||Date.now()>=deadline)return
    this.busy=true
    let timer:NodeJS.Timeout|undefined
    const expired=new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>{
      client.close();reject(new ExecutionControlError('SERVICE_UNAVAILABLE'))
    },Math.max(1,deadline-Date.now()))})
    try {
      const status=await Promise.race([client.call({method:'get_status'}),expired])
      if(!isExecutionControlStatus(status)||!isDeepStrictEqual(status.owner,this.owner))throw new ExecutionControlError('STALE_INSTANCE')
      for(const [id,original] of this.pending) {
        if(Date.now()>=deadline)break
        try {
          const result=await Promise.race([client.call({method:'retire_domain',domain_id:id}),expired])
          if(result!==null)throw new ExecutionControlError('SERVICE_UNAVAILABLE')
        }catch(error) {
          if(!(error instanceof ExecutionControlError)||error.code!=='UNAUTHORIZED')break
          console.warn('[execution metadata] original retirement session ended without new exit proof: '+id)
        }
        if(this.pending.get(id)===original)this.pending.delete(id)
        if(!this.overflow && this.pending.size < this.capacity)this.reportedFull=false
      }
    }catch(error){
      if(error instanceof ExecutionControlError&&error.code==='STALE_INSTANCE')client.close()
      // Known stopped business remains stopped. Root keeps the original metadata reservation.
    }finally{clearTimeout(timer);this.busy=false}
  }
}
