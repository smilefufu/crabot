import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { listenExecutionServices } from './execution-service-listener.js'
import { acquireExecutionPlatformOwner } from './execution-platform-owner.js'

vi.mock('node:net',()=>({createServer:vi.fn()}))
afterEach(()=>{vi.restoreAllMocks()})
const control='/run/crabot-execution-control',startup='/run/crabot-execution-startup'
const owner={pid:process.pid,parent:1,owner:'0',started:'boot:start',executable:'/opt/crabot/node'}
function fixture(){
  vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'geteuid').mockReturnValue(0)
  const files=new Map<string,Buffer>(),sockets=new Set<string>(),descriptors=new Map<number,{file:string;offset:number}>();let next=10,held=false,fail=''
  const native={inspectProcess:vi.fn(()=>({...owner})),isProcessExited:vi.fn(()=>true),
    tryFileLock:vi.fn(()=>{if(held)return null;held=true;files.set(control+'/service.lock',Buffer.from('{}'));return {handle:'owned'}}),
    releaseFileLock:vi.fn(()=>{held=false})}
  const enoent=()=>Object.assign(new Error('missing'),{code:'ENOENT'})
  const stat=(file:string)=>({uid:0,mode:files.has(file)||sockets.has(file)?0o644:0o755,nlink:1,size:files.get(file)?.length??0,
    isDirectory:()=>!files.has(file)&&!sockets.has(file),isFile:()=>files.has(file),isSocket:()=>sockets.has(file)}) as fs.Stats
  vi.spyOn(fs,'realpathSync').mockImplementation(file=>String(file))
  vi.spyOn(fs,'lstatSync').mockImplementation(file=>{
    const name=String(file)
    if(!files.has(name)&&!sockets.has(name)&&!['/','/run',control,startup].includes(name))throw enoent()
    return stat(name)
  })
  vi.spyOn(fs,'opendirSync').mockImplementation((directory)=>{
    const names=[...files.keys(),...sockets].filter(n=>n.startsWith(String(directory)+'/')).map(n=>n.slice(String(directory).length+1));let i=0
    return {readSync:()=>i<names.length?{name:names[i++]}:null,closeSync:()=>{}} as fs.Dir
  })
  vi.spyOn(fs,'openSync').mockImplementation(file=>{
    const name=String(file),fd=next++;if(!files.has(name)&&name!==control&&name!==startup)files.set(name,Buffer.alloc(0))
    descriptors.set(fd,{file:name,offset:0});return fd
  })
  vi.spyOn(fs,'fstatSync').mockImplementation(fd=>stat(descriptors.get(fd)!.file))
  vi.spyOn(fs,'readSync').mockImplementation(((fd:number,bytes:Buffer,offset:number,length:number)=>{
    const d=descriptors.get(fd)!,source=files.get(d.file)!,count=Math.min(length,source.length-d.offset);source.copy(bytes,offset,d.offset,d.offset+count);d.offset+=count;return count
  }) as typeof fs.readSync)
  vi.spyOn(fs,'writeFileSync').mockImplementation((fd,data)=>{files.set(descriptors.get(Number(fd))!.file,Buffer.from(String(data)))})
  vi.spyOn(fs,'closeSync').mockImplementation(fd=>{descriptors.delete(fd)})
  vi.spyOn(fs,'fchmodSync').mockImplementation(()=>{});vi.spyOn(fs,'chmodSync').mockImplementation(()=>{});vi.spyOn(fs,'fsyncSync').mockImplementation(()=>{})
  vi.spyOn(fs,'renameSync').mockImplementation((from,to)=>{if(String(to).startsWith(fail)&&fail)throw new Error('publication failed');files.set(String(to),files.get(String(from))!);files.delete(String(from))})
  vi.spyOn(fs,'unlinkSync').mockImplementation(file=>{files.delete(String(file));sockets.delete(String(file))})
  class Listener extends EventEmitter {
    listening=false;file=''
    constructor(readonly accept:(socket:Socket)=>void){super()}
    listen(file:string){this.file=file;this.listening=true;sockets.add(file);queueMicrotask(()=>this.emit('listening'));return this}
    close(done?:(error?:Error)=>void){this.listening=false;sockets.delete(this.file);queueMicrotask(()=>done?.());return this}
  }
  const listeners:Listener[]=[]
  vi.mocked(createServer).mockImplementation((accept:any)=>{const listener=new Listener(accept);listeners.push(listener);return listener as never})
  const services={control:{accept:vi.fn(),close:vi.fn(async()=>{})},startup:{accept:vi.fn(),close:vi.fn(async()=>{})},close:vi.fn(async()=>{})}
  const factory=vi.fn(async(_generation:string,assertOwner:()=>void)=>{expect(held).toBe(true);assertOwner();return services})
  return {native,services,factory,files,sockets,listeners,descriptors,held:()=>held,failPublish:()=>{fail=startup}}
}
const settle=async()=>{for(let i=0;i<20;i++)await Promise.resolve()}

it('installation and both runtime surfaces compete for the same native writer lock', async()=>{
  const f=fixture(), installer=acquireExecutionPlatformOwner(f.native)
  await expect(listenExecutionServices(f.native,f.factory)).rejects.toThrow('already owns')
  expect(f.factory).not.toHaveBeenCalled();expect(f.sockets.size).toBe(0)
  installer.release()
  const service=await listenExecutionServices(f.native,f.factory)
  expect(()=>acquireExecutionPlatformOwner(f.native)).toThrow('already owns')
  await service.close()
  expect(()=>installer.assertOwner()).toThrow('owner changed')
  const replacement=acquireExecutionPlatformOwner(f.native);replacement.release()
})

it('a changed native installer identity cannot dispatch or release the old ownership',()=>{
  const f=fixture(), installer=acquireExecutionPlatformOwner(f.native)
  f.native.inspectProcess.mockReturnValue({...owner,started:'replacement'})
  expect(()=>installer.assertOwner()).toThrow('owner changed')
  expect(()=>installer.release()).toThrow('owner changed')
  expect(f.native.releaseFileLock).not.toHaveBeenCalled()
})

it('a caller cannot rewrite the native authority through the exported identity snapshot',()=>{
  const f=fixture(), installer=acquireExecutionPlatformOwner(f.native)
  installer.identity.started='replacement'
  f.native.inspectProcess.mockReturnValue({...owner,started:'replacement'})
  expect(()=>installer.assertOwner()).toThrow('owner changed')
  f.native.inspectProcess.mockReturnValue({...owner});installer.release()
})

it.each([control,startup,'/run','/'])('rejects employee-inaccessible publication ancestry before creating platform state: %s',async directory=>{
  const f=fixture(),stat=vi.mocked(fs.lstatSync).getMockImplementation()!
  vi.mocked(fs.lstatSync).mockImplementation(((file:any)=>{
    const info=stat(file) as fs.Stats
    if(String(file)===directory)info.mode=0o700
    return info
  }) as typeof fs.lstatSync)
  await expect(listenExecutionServices(f.native,f.factory)).rejects.toThrow('not accessible to instance users')
  expect(f.native.tryFileLock).not.toHaveBeenCalled();expect(f.factory).not.toHaveBeenCalled()
  expect(f.files.size).toBe(0);expect(f.sockets.size).toBe(0);expect(fs.chmodSync).not.toHaveBeenCalled()
})
it('accepts protected 0711 publication ancestry without widening its permissions',async()=>{
  const f=fixture(),stat=vi.mocked(fs.lstatSync).getMockImplementation()!
  vi.mocked(fs.lstatSync).mockImplementation(((file:any)=>{
    const info=stat(file) as fs.Stats
    if(info.isDirectory())info.mode=0o711
    return info
  }) as typeof fs.lstatSync)
  const service=await listenExecutionServices(f.native,f.factory)
  expect(vi.mocked(fs.chmodSync).mock.calls.every(([file])=>String(file).endsWith('.sock'))).toBe(true)
  await service.close()
})

it('constructs both surfaces only under one actual owner and publishes the same generation',async()=>{
  const f=fixture(),service=await listenExecutionServices(f.native,f.factory)
  expect(f.native.tryFileLock).toHaveBeenCalledOnce();expect(f.factory).toHaveBeenCalledOnce()
  expect(service.descriptors.control.generation).toBe(service.descriptors.startup.generation)
  expect(JSON.parse(f.files.get(control+'/service.json')!.toString()).server).toEqual(owner)
  expect(f.descriptors.size).toBe(0)
  await service.close();expect(f.native.releaseFileLock).toHaveBeenCalledOnce();expect(f.sockets.size).toBe(0)
})
it('keeps the singleton lock until both request drains and shared cleanup truly finish',async()=>{
  const f=fixture();let finishStartup!:()=>void,finishShared!:()=>void
  f.services.startup.close.mockImplementation(()=>new Promise(resolve=>{finishStartup=resolve}))
  f.services.close.mockImplementation(()=>new Promise(resolve=>{finishShared=resolve}))
  const service=await listenExecutionServices(f.native,f.factory),closing=service.close()
  expect(service.close()).toBe(closing);await settle()
  expect(f.services.control.close).toHaveBeenCalledOnce();expect(f.services.startup.close).toHaveBeenCalledOnce()
  expect(f.services.close).not.toHaveBeenCalled();expect(f.native.releaseFileLock).not.toHaveBeenCalled()
  const other=vi.fn();await expect(listenExecutionServices(f.native,other)).rejects.toThrow('already owns');expect(other).not.toHaveBeenCalled()
  finishStartup();await settle();expect(f.services.close).toHaveBeenCalledOnce();expect(f.native.releaseFileLock).not.toHaveBeenCalled()
  finishShared();await closing;expect(f.held()).toBe(false)
  expect(f.files.has(control+'/service.json')).toBe(false);expect(f.files.has(startup+'/service.json')).toBe(false)
})
it('fails publication as a group, drains constructed components and admits no partial requests',async()=>{
  const f=fixture();f.failPublish()
  await expect(listenExecutionServices(f.native,f.factory)).rejects.toThrow('publication failed')
  expect(f.services.control.close).toHaveBeenCalledOnce();expect(f.services.startup.close).toHaveBeenCalledOnce();expect(f.services.close).toHaveBeenCalledOnce()
  expect(f.held()).toBe(false);expect(f.sockets.size).toBe(0)
  expect(f.files.has(control+'/service.json')).toBe(false)
})
it('retains ownership after failed cleanup, rather than allowing another writer',async()=>{
  const f=fixture();f.services.close.mockRejectedValueOnce(new Error('shared cleanup unknown'))
  const service=await listenExecutionServices(f.native,f.factory)
  await expect(service.close()).rejects.toThrow('shared cleanup unknown')
  expect(f.held()).toBe(true);expect(f.native.releaseFileLock).not.toHaveBeenCalled()
  await expect(listenExecutionServices(f.native,f.factory)).rejects.toThrow('already owns')
})
it('does not reclaim publication from an old live process just because its lock became available',async()=>{
  const f=fixture(),generation='a0000000-0000-4000-8000-000000000001'
  f.files.set(control+'/service.json',Buffer.from(JSON.stringify({version:1,generation,socket_name:'s-'+generation+'.sock',server:owner})))
  await expect(listenExecutionServices(f.native,f.factory)).rejects.toThrow('still live or unknown')
  expect(f.factory).not.toHaveBeenCalled();expect(f.native.releaseFileLock).toHaveBeenCalledOnce()
})
it('removes only the original dead publication and refuses unowned leftovers before constructing anything',async()=>{
  const f=fixture(),generation='a0000000-0000-4000-8000-000000000001',socket='s-'+generation+'.sock'
  f.files.set(control+'/service.json',Buffer.from(JSON.stringify({version:1,generation,socket_name:socket,server:{...owner,pid:9}})))
  f.sockets.add(control+'/'+socket)
  const service=await listenExecutionServices(f.native,f.factory)
  expect(f.sockets.has(control+'/'+socket)).toBe(false);await service.close()
  f.files.set(startup+'/.unknown.tmp',Buffer.from('original'))
  const factory=vi.fn();await expect(listenExecutionServices(f.native,factory)).rejects.toThrow('administrator repair')
  expect(factory).not.toHaveBeenCalled();expect(f.files.get(startup+'/.unknown.tmp')!.toString()).toBe('original')
})
