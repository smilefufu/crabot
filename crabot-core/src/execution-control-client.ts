import path from 'node:path'
import { createConnection, type Socket } from 'node:net'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { createExecutionRpcSession, validateExecutionRpcLimits, type ExecutionRpcLimits } from './execution-rpc-session.js'
import { readExecutionControlDescriptor } from './execution-control-listener.js'
import { ExecutionControlError, parseExecutionControlRequest } from './execution-control-protocol.js'
import type { ExecutionControlDomain, ExecutionControlRequest, ExecutionControlResult, ExecutionControlRequestBase } from './execution-control-types.js'

type Session=Awaited<ReturnType<typeof connectExecutionChannel<ExecutionControlRequest,ExecutionControlResult>>>
export type ExecutionControlClient=Session & {
  /** Core calls this only after consuming stopped and closing the original I/O callbacks. */
  consumeStopped?(domain:ExecutionControlDomain,deadline:number):Promise<void>
}

type PeerCredentials=Pick<WorkerProcessIdentity,'owner'|'pid'|'started'>
const same=(expected:WorkerProcessIdentity,actual:PeerCredentials|null)=>!!actual && actual.owner===expected.owner && actual.pid===expected.pid
  && actual.started===expected.started

/** Authenticates root before sending any business bytes. No reconnect/retry or backend key. */
export function connectExecutionControl(directory:string,inspectPeer:(fd:number)=>PeerCredentials|null,limits:ExecutionRpcLimits):Promise<ExecutionControlClient> {
  return connectExecutionChannel<ExecutionControlRequest,ExecutionControlResult>(directory,inspectPeer,limits,parseExecutionControlRequest,
    request=>['create_domain','stop_domain','retire_domain','write_input','save_user_sandbox_setting','confirm_disable_user_sandbox'].includes(request.method))
}

/** Neutral root-authenticated transport. Each caller supplies its own strict protocol and mutation semantics. */
export async function connectExecutionChannel<Request extends ExecutionControlRequestBase,Result extends object|null>(
  directory:string,inspectPeer:(fd:number)=>PeerCredentials|null,limits:ExecutionRpcLimits,parse:(value:unknown)=>Request,isMutation:(request:Request)=>boolean) {
  validateExecutionRpcLimits(limits)
  const {socket,generation,current}=await openExecutionSocket(directory,inspectPeer,limits.requestMs)
  try { return createExecutionRpcSession<Request,Result>(socket,generation,current,limits,parse,isMutation) }
  catch { socket.destroy();throw new ExecutionControlError('SERVICE_UNAVAILABLE') }
}

/** Open the selected Root socket without granting any method or accepting peer identity from a frame. */
export async function openExecutionSocket(directory:string,inspectPeer:(fd:number)=>PeerCredentials|null,requestMs:number) {
  if (!Number.isSafeInteger(requestMs) || requestMs < 1) throw new ExecutionControlError('INVALID_REQUEST')
  const descriptor=readExecutionControlDescriptor(directory)
  const socket=createConnection(path.join(directory,descriptor.socket_name))
  socket.on('error',()=>{})
  try {
    await new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>finish(new ExecutionControlError('SERVICE_UNAVAILABLE')),requestMs)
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
    return {socket,generation:descriptor.generation,current}
  }catch{socket.destroy();throw new ExecutionControlError('SERVICE_UNAVAILABLE')}
}
