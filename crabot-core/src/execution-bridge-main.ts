import fs from 'node:fs'
import { createServer } from 'node:net'
import { ExecutionBridgeServer } from './execution-bridge-server.js'
import { ExecutionExecdClient } from './execution-execd-client.js'
import { ExecutionPipe, ExecutionPipeBudget } from './execution-pipe.js'
import { controlUuid } from './execution-control-protocol.js'
import { executionWorkloadCommand } from './execution-workload.js'

/** Container entrypoint only; never a host daemon or a tool for arbitrary host commands. */
async function main():Promise<void> {
  const domain=process.env.CRABOT_DOMAIN_ID,token=process.env.CRABOT_BRIDGE_TOKEN,execdToken=process.env.CRABOT_EXECD_TOKEN
  const uid=process.env.CRABOT_WORKLOAD_UID,gid=process.env.CRABOT_WORKLOAD_GID
  if(process.platform!=='linux'||!controlUuid(domain)||!token||!/^[a-f0-9]{64}$/.test(token)
    ||!execdToken||!/^[a-f0-9]{64}$/.test(execdToken)||!uid||!/^[1-9][0-9]{0,9}$/.test(uid)||Number(uid)>0xfffffffe
    ||!gid||!/^(0|[1-9][0-9]{0,9})$/.test(gid)||Number(gid)>0xfffffffe
    ||process.getuid?.()!==Number(uid)||process.getgid?.()!==Number(gid))throw new Error('configuration')
  const directory='/run/crabot-bridge',socketPath=directory+'/control.sock'
  const parent=fs.lstatSync(directory)
  if(!parent.isDirectory()||parent.uid!==Number(uid)||parent.mode&0o077||fs.existsSync(socketPath))throw new Error('socket directory')
  const endpoint={address:'http://127.0.0.1:44772',headers:{'X-EXECD-ACCESS-TOKEN':execdToken}}
  const execd=new ExecutionExecdClient(endpoint,{timeoutMs:10000,maxResponseBytes:65536,maxRequests:2})
  const budget=new ExecutionPipeBudget(2*1024*1024,2*1024*1024)
  const bridge=new ExecutionBridgeServer(domain,token,async()=>{
    const session=await execd.startPipe('/workspace',executionWorkloadCommand)
    return ExecutionPipe.open(endpoint,session,domain,budget,{frameBytes:65536,bufferBytes:262144,pendingBytes:131072,openMs:10000,writeMs:10000},()=>{})
  },{connections:4,inFlight:2,requestsPerSecond:128,frameBytes:65536,pendingBytes:131080,authMs:1000,requestMs:15000})
  const listener=createServer(socket=>bridge.accept(socket))
  await new Promise<void>((resolve,reject)=>{
    listener.once('error',reject)
    // Root can observe the Unix socket as soon as listen binds it.
    const previousUmask=process.umask(0o177)
    try{listener.listen(socketPath,resolve)}
    finally{process.umask(previousUmask)}
  })
  const stop=()=>{bridge.close();execd.close();listener.close()}
  listener.on('error',()=>{stop();process.exitCode=1})
  process.once('SIGTERM',stop);process.once('SIGINT',stop)
}

if(require.main===module)void main().catch(()=>{process.stderr.write('WORK_BRIDGE_UNAVAILABLE\n');process.exitCode=1})
