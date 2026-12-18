import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPoolWorkspaceBoot, executionPoolWorkspaceRequestHash, openExecutionPoolWorkspaceProducer } from './execution-pool-workspace-boot.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { executionAccountBinding } from './execution-account-binding.js'
import type { ExecutionPoolWorkspaceBootRequest } from './execution-pool-workspace-boot-types.js'

// Real private request/output files. Native identities, source FDs and mounts are explicit seams.
const directories:string[]=[],uuid=(n:number)=>'70000000-0000-4000-8000-'+String(n).padStart(12,'0')
afterEach(()=>{vi.restoreAllMocks();for(const d of directories.splice(0))fs.rmSync(d,{recursive:true,force:true})})
function fixture(){
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-workspace-boot-')));directories.push(directory);fs.chmodSync(directory,0o700)
  const account={uid:62001,gid:62001,user:'qa1',home:'/home/qa1',data_dir:'/home/qa1/.crabot/data-100',port_offset:100}
  const request:ExecutionPoolWorkspaceBootRequest={context:{operation_id:uuid(2),binding:{core_id:'a'.repeat(64),profile_sha256:'b'.repeat(64),boot_id:uuid(2)},source_boot_id:uuid(1)},
    operation_id:uuid(12),instance_id:createHash('sha256').update(account.uid+'\0'+account.data_dir).digest('hex'),account,
    source:{version:1,operation_id:uuid(1),binding_sha256:executionAccountBinding(account),profile_sha256:'c'.repeat(64),boot_id:uuid(1),workspace:{device:'1',inode:'99'}}}
  const owner=vi.fn(),original=structuredClone(request.source)
  let parent={pid:100,parent:1,owner:'0',started:'root1',executable:'/opt/crabot/node'},producer={pid:200,parent:100,owner:'0',started:'child1',executable:parent.executable},mounted=false,live=false
  const driver={current:vi.fn(),parent:vi.fn(()=>structuredClone(parent)),source:vi.fn(),fresh:vi.fn(()=>{if(mounted)throw new Error('already mounted')}),
    mounted:vi.fn(()=>mounted),inspectProcess:vi.fn(()=>live?structuredClone(producer):null),launch:vi.fn(async()=>{
      const child=openExecutionPoolWorkspaceProducer(directory,account.uid,request.operation_id,producer);child.current();mounted=true;child.complete()
    })}
  const open=(recover=false)=>new ExecutionPoolWorkspaceBoot(directory,account.uid,owner,recover)
  const file=path.join(directory,'u62001.json'),result=path.join(directory,'u62001-result.json')
  const next=(n:number)=>{request.context={...request.context,operation_id:uuid(n),source_boot_id:request.context.binding.boot_id,binding:{...request.context.binding,boot_id:uuid(n)}};
    request.operation_id=uuid(10+n);parent={...parent,pid:100+n,started:'root'+n};producer={...producer,pid:200+n,parent:parent.pid,started:'child'+n};mounted=false;live=false}
  return {directory,request,owner,driver,open,file,result,original,next,live:(v:boolean)=>{live=v},mounted:(v:boolean)=>{mounted=v},
    reparent:()=>{parent={...parent,pid:120,started:'new Root'};producer={...producer,parent:120}},producer:()=>producer}
}

describe.skipIf(!process.getuid)('pool workspace boot and independent producer receipt',()=>{
  it('persists dispatch/output before child birth; original completion is observed without replay or changing first receipt',async()=>{
    const f=fixture(),launch=f.driver.launch.getMockImplementation()!
    f.driver.launch.mockImplementation(async()=>{
      expect(f.open().read()!.current).toMatchObject({phase:'dispatching',parent:{pid:100}})
      expect(JSON.parse(fs.readFileSync(f.result,'utf8'))).toEqual({version:1,request_sha256:executionPoolWorkspaceRequestHash(f.request),producer:null,workspace:null});await launch()
    })
    await f.open(true).recover(f.request,f.driver);expect(f.open().observe(f.request,f.driver)).toBe(true)
    await f.open(true).recover(f.request,f.driver);expect(f.driver.launch).toHaveBeenCalledOnce();expect(f.request.source).toEqual(f.original)
    expect(fs.readdirSync(f.directory).sort()).toEqual(['u62001-result.json','u62001.json'])
  })
  it('refuses completion while the original producer lives, then observes its actual exit',async()=>{
    const f=fixture();f.live(true);await expect(f.open(true).recover(f.request,f.driver)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.open().read()!.current.phase).toBe('dispatching');f.live(false);await f.open(true).recover(f.request,f.driver)
    expect(f.open().observe(f.request,f.driver)).toBe(true);expect(f.driver.launch).toHaveBeenCalledOnce()
  })
  it.each(['absent','partial'] as const)('never relaunches an unknown %s completion, including after a writer change',async kind=>{
    const f=fixture();f.driver.launch.mockImplementation(async()=>{
      if(kind==='partial'){openExecutionPoolWorkspaceProducer(f.directory,62001,f.request.operation_id,f.producer());f.mounted(true)}
      throw new Error('dispatch outcome unknown')
    })
    await expect(f.open(true).recover(f.request,f.driver)).rejects.toThrow('dispatch outcome unknown');const before=fs.readFileSync(f.file)
    f.reparent();await expect(f.open(true).recover(f.request,f.driver)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(fs.readFileSync(f.file)).toEqual(before);expect(f.driver.launch).toHaveBeenCalledOnce()
  })
  it('retains a child completion when its launch reply is lost',async()=>{
    const f=fixture(),launch=f.driver.launch.getMockImplementation()!
    f.driver.launch.mockImplementation(async()=>{await launch();throw new Error('reply lost')})
    await expect(f.open(true).recover(f.request,f.driver)).rejects.toThrow('reply lost');await f.open(true).recover(f.request,f.driver)
    expect(f.open().read()!.current.phase).toBe('completed');expect(f.driver.launch).toHaveBeenCalledOnce()
  })
  it('preserves the original parent and output across owner loss without relaunching from a new Root',async()=>{
    const f=fixture(),launch=f.driver.launch.getMockImplementation()!
    f.driver.launch.mockImplementation(async()=>{await launch();f.owner.mockImplementation(()=>{throw new Error('writer lost')})})
    await expect(f.open(true).recover(f.request,f.driver)).rejects.toThrow('writer lost');f.owner.mockReset();f.reparent()
    await f.open(true).recover(f.request,f.driver);expect(f.open().read()!.current.parent!.pid).toBe(100);expect(f.driver.launch).toHaveBeenCalledOnce()
  })
  it.each(['source','flags','native'] as const)('retains dispatching if current %s cannot be verified',async change=>{
    const f=fixture(),launch=f.driver.launch.getMockImplementation()!
    f.driver.launch.mockImplementation(async()=>{await launch();if(change==='source')f.driver.source.mockImplementation(()=>{throw new Error('source replaced')});
      if(change==='flags')f.mounted(false);if(change==='native')f.driver.inspectProcess.mockImplementation(()=>{throw new Error('Native unknown')})})
    await expect(f.open(true).recover(f.request,f.driver)).rejects.toThrow();expect(f.open().read()!.current.phase).toBe('dispatching')
  })
  it.each(['pending','completed'] as const)('resumes the original after the %s file acknowledgement was lost',async phase=>{
    const f=fixture(),write=ExecutionPlatformRecordFile.prototype.write;let lost=false
    vi.spyOn(ExecutionPlatformRecordFile.prototype,'write').mockImplementation(function(this:ExecutionPlatformRecordFile<any>,v:any,...args:any[]){
      write.call(this,v,...args);if(!lost&&(phase==='pending'?v.request_sha256&&v.producer===null:v.current?.phase==='completed')){lost=true;throw new Error('ack lost')}
    })
    await expect(f.open(true).recover(f.request,f.driver)).rejects.toThrow('ack lost')
    if(phase==='pending'){expect(f.open().read()!.current).toMatchObject({phase:'prepared',parent:null});expect(f.driver.launch).not.toHaveBeenCalled();f.reparent()}
    await f.open(true).recover(f.request,f.driver);expect(f.open().observe(f.request,f.driver)).toBe(true);expect(f.driver.launch).toHaveBeenCalledOnce()
    expect(f.open().read()!.current.parent!.pid).toBe(phase==='pending'?120:100)
  })
  it('keeps a bounded prior attempt and original source across new boots after an incomplete predecessor',async()=>{
    const f=fixture();f.driver.launch.mockRejectedValueOnce(new Error('unknown dispatch'))
    await expect(f.open(true).recover(f.request,f.driver)).rejects.toThrow('unknown dispatch');const first=f.open().read()!.current
    f.next(3);await f.open(true).recover(f.request,f.driver);expect(f.open().read()!.previous).toEqual(first)
    const second=f.open().read()!.current;f.next(4);await f.open(true).recover(f.request,f.driver)
    expect(f.open().read()!.previous).toEqual(second);expect(f.open().read()!.current.request.source).toEqual(f.original)
    expect(f.driver.launch).toHaveBeenCalledTimes(3);expect(fs.readdirSync(f.directory)).toHaveLength(2)
  })
  it.each(['account','operation','context'] as const)('refuses substituted same-boot %s before changing a record',async change=>{
    const f=fixture();await f.open(true).recover(f.request,f.driver);const before=fs.readFileSync(f.file),changed=structuredClone(f.request)
    if(change==='account')changed.account.home='/home/other';if(change==='operation')changed.operation_id=uuid(999);if(change==='context')changed.context.operation_id=uuid(999)
    await expect(f.open(true).recover(changed,f.driver)).rejects.toThrow();expect(fs.readFileSync(f.file)).toEqual(before);expect(f.driver.launch).toHaveBeenCalledOnce()
  })
  it('rejects a replaced output and a second producer without effects',async()=>{
    const f=fixture();await f.open(true).recover(f.request,f.driver)
    expect(()=>openExecutionPoolWorkspaceProducer(f.directory,62001,f.request.operation_id,f.producer())).toThrow('OUTCOME_UNKNOWN')
    const v=JSON.parse(fs.readFileSync(f.result,'utf8'));v.producer.parent=999;fs.writeFileSync(f.result,JSON.stringify(v)+'\n')
    expect(()=>f.open().observe(f.request,f.driver)).toThrow('OUTCOME_UNKNOWN');expect(f.driver.launch).toHaveBeenCalledOnce()
  })
  it('ordinary observation has no preparation effects',()=>{
    const f=fixture();expect(f.open().observe(f.request,f.driver)).toBe(false);expect(fs.readdirSync(f.directory)).toEqual([])
    expect(f.driver.launch).not.toHaveBeenCalled();expect(f.driver.fresh).not.toHaveBeenCalled()
  })
})
