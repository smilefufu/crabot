import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionControlDescriptor } from './execution-control-types.js'
import { controlUuid } from './execution-control-protocol.js'

interface ExecutionSocketService { accept(socket: Socket): void; close(): Promise<void> }

const descriptorName='service.json'
export interface ExecutionControlLockNative {
  inspectProcess(pid: number): WorkerProcessIdentity | null
  tryFileLock(file: string, metadata: string): unknown
  releaseFileLock(handle: unknown): void
}

/** Existing root-controlled directories only. Never creates a new authority under an employee path. */
export function verifyExecutionControlDirectory(directory: string): void {
  if (process.platform!=='linux' || directory!==path.resolve(directory) || directory==='/' || fs.realpathSync(directory)!==directory) throw new Error('Unprotected execution control directory')
  for (let current=directory;;current=path.dirname(current)) {
    const info=fs.lstatSync(current)
    if (!info.isDirectory() || info.uid!==0 || info.mode&0o022) throw new Error('Unprotected execution control directory')
    if (!(info.mode&0o001)) throw new Error('Execution control directory is not accessible to instance users: '+current)
    if(current===path.dirname(current))break
  }
}

function verifyFile(file: string): void {
  const info=fs.lstatSync(file)
  if (!info.isFile() || info.uid!==0 || info.mode&0o022 || info.nlink!==1 || info.size>8192) throw new Error('Unprotected execution control record')
}

export function readExecutionControlDescriptor(directory: string): ExecutionControlDescriptor {
  verifyExecutionControlDirectory(directory)
  const file=path.join(directory,descriptorName);verifyFile(file)
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
  try {
    const stat=fs.fstatSync(fd)
    if(!stat.isFile() || stat.uid!==0 || stat.mode&0o022 || stat.nlink!==1 || stat.size>8192)throw new Error('Unprotected execution control record')
    const bytes=Buffer.alloc(8193),length=fs.readSync(fd,bytes,0,bytes.length,0)
    if(length>8192)throw new Error('Execution control descriptor exceeds limit')
    const value=JSON.parse(bytes.subarray(0,length).toString('utf8')) as ExecutionControlDescriptor
    const peer=value?.server
    if(value.version!==1 || !controlUuid(value.generation) || value.socket_name!=='s-'+value.generation+'.sock'
      || Object.keys(value).sort().join(',')!=='generation,server,socket_name,version'
      || !peer || Object.keys(peer).sort().join(',')!=='executable,owner,parent,pid,started'
      || peer.owner!=='0' || !Number.isSafeInteger(peer.pid) || peer.pid<1 || !Number.isSafeInteger(peer.parent) || peer.parent<0
      || typeof peer.started!=='string' || !peer.started || typeof peer.executable!=='string' || !path.isAbsolute(peer.executable)) throw new Error('Invalid execution control descriptor')
    return value
  } finally { fs.closeSync(fd) }
}

/** No service entrypoint yet: production must additionally verify control budgets and fixed backend programs. */
export async function listenExecutionControl(directory: string, native: ExecutionControlLockNative,
  makeServer: (generation: string)=>ExecutionSocketService): Promise<{descriptor:ExecutionControlDescriptor;close():Promise<void>}> {
  if(process.geteuid?.()!==0)throw new Error('Execution control requires the administrator service')
  verifyExecutionControlDirectory(directory)
  const lockFile=path.join(directory,'service.lock')
  try {verifyFile(lockFile)}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  const handle=native.tryFileLock(lockFile,JSON.stringify({pid:process.pid}))
  if(!handle)throw new Error('Execution control service already owns the platform')
  let server:ExecutionSocketService|undefined
  const generation=randomUUID(),socketPath=path.join(directory,'s-'+generation+'.sock'),temporary=path.join(directory,'.'+generation+'.tmp')
  const listener=createServer(socket=>server!.accept(socket))
  let published=false
  try {
    verifyFile(lockFile)
    const identity=native.inspectProcess(process.pid)
    if(!identity || identity.owner!=='0')throw new Error('Execution control server identity unavailable')
    const descriptor:ExecutionControlDescriptor={version:1,generation,socket_name:path.basename(socketPath),server:identity}
    server=makeServer(generation)
    await new Promise<void>((resolve,reject)=>{listener.once('error',reject);listener.listen(socketPath,()=>{listener.off('error',reject);resolve()})})
    listener.on('error',()=>{void server!.close()})
    fs.chmodSync(socketPath,0o666)
    try {verifyFile(path.join(directory,descriptorName))}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
    const fd=fs.openSync(temporary,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o644)
    try{fs.fchmodSync(fd,0o644);fs.writeFileSync(fd,JSON.stringify(descriptor)+'\n');fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
    fs.renameSync(temporary,path.join(directory,descriptorName));published=true
    let closing:Promise<void>|undefined
    return {descriptor,close:()=>closing??=(async()=>{
      const stopped=new Promise<void>(resolve=>listener.close(()=>resolve()))
      await server!.close();await stopped
      // Keep the singleton lock until all in-flight operations have actually settled.
      if(readExecutionControlDescriptor(directory).generation!==generation)throw new Error('Execution control publication changed')
      fs.unlinkSync(path.join(directory,descriptorName))
      native.releaseFileLock(handle)
    })()}
  }catch(error){
    listener.close();await server?.close()
    for(const file of [temporary,socketPath,...published?[path.join(directory,descriptorName)]:[]]) {
      try{fs.unlinkSync(file)}catch(cleanup){if((cleanup as NodeJS.ErrnoException).code!=='ENOENT')throw cleanup}
    }
    native.releaseFileLock(handle);throw error
  }
}
