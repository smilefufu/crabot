import { BoundedExecutionHttp, type ExecutionHttpLimits } from './bounded-execution-http.js'
import { parseExecutionLoopbackEndpoint, type ExecutionLoopbackEndpoint } from './execution-loopback-endpoint.js'
import { ExecutionControlError } from './execution-control-protocol.js'

/** Local to its work domain. Holds no platform key, engine socket or host execution ability. */
export class ExecutionExecdClient {
  private readonly http:BoundedExecutionHttp
  private readonly target:{port:number;headers:Record<string,string>}
  constructor(endpoint:ExecutionLoopbackEndpoint,limits:ExecutionHttpLimits) {
    this.target=parseExecutionLoopbackEndpoint(endpoint);this.http=new BoundedExecutionHttp(limits)
  }
  async startPipe(cwd:string,command:string):Promise<string> {
    const response=await this.http.request(this.target,'/pty','POST',{cwd,command})
    const value=response.value as {session_id?:unknown}|null
    if(response.status<200||response.status>=300||!value||typeof value.session_id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(value.session_id))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    return value.session_id
  }
  close():void {this.http.close()}
}
